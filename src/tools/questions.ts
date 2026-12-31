import { randomUUID } from "node:crypto"
import type { Phase } from "../phases.ts"
import type { TestRun } from "../exercises.ts"
import { CONFIDENCE_LEVELS, exerciseHelp, type LearnerAnswer } from "../questions.ts"
import { Refusal, sessionKind, topicPlan, type Runtime } from "../runtime.ts"
import { ANSWERS_KEPT, mutateSession, type AnswerRecord, type OpenQuestion, type SessionState } from "../state.ts"
import { clip, type QuestionType } from "../store/log.ts"
import { isSlug, today } from "../store/vault.ts"
import { oneOf, schema, text, textList, type CallContext, type ToolSpec } from "./define.ts"
import { fenced, submit, TEST_VERDICT, type Submission } from "./submission.ts"
import { refuseWhileOpen } from "./topics.ts"

/** Which question types each phase asks. */
export const PHASE_TYPES: Record<Phase, readonly QuestionType[]> = {
  probe: ["probe"],
  teach: ["predict", "check"],
  review: ["recall", "discrimination", "reverse"],
  practice: ["recall", "discrimination", "reverse", "composition"],
}
const ALL_TYPES = [...new Set(Object.values(PHASE_TYPES).flat())]

const letter = (index: number) => String.fromCharCode(65 + index)
const clock = (date: Date) => `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim()

/** Fisher–Yates on a copy. */
export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

/** The options in the order the learner sees, and where the correct one landed. Models put it at B far too often. */
function readOptions(input: Record<string, unknown>, random: () => number): { options: string[]; correctIndex: number } {
  const raw = input.options
  if (!Array.isArray(raw) || raw.some((option) => typeof option !== "string" || !option.trim())) {
    throw new Refusal("`options` must be a list of non-empty strings.")
  }
  const options = (raw as string[]).map((option) => option.trim())
  if (options.length < 2 || options.length > 6) throw new Refusal("give 2–6 options.")
  if (new Set(options.map(oneLine)).size !== options.length) throw new Refusal("options must be different from each other.")
  if (options.every((option, i) => option.startsWith(`${letter(i)}.`) || option.startsWith(`${letter(i)})`))) {
    throw new Refusal("write the options without letters; they are shuffled and lettered when they are shown.")
  }
  if (options.some((option) => /\bof the above\b/i.test(option))) {
    throw new Refusal('options are shuffled, so none may say "of the above". Write each option as its own claim.')
  }
  // The key repeats the option's text, not its number: a wrong number is easy to write and marks right answers wrong.
  const correct = oneLine(text((input.answerKey ?? {}) as Record<string, unknown>, "correctOption", { max: 4000 })!)
  if (!options.some((option) => oneLine(option) === correct)) {
    throw new Refusal(`answerKey.correctOption must repeat one of the options exactly:\n${options.map((option) => `- ${option}`).join("\n")}`)
  }
  const shown = shuffled(options, random)
  return { options: shown, correctIndex: shown.findIndex((option) => oneLine(option) === correct) }
}

/** Checks that this phase asks this type of question, about a plan node or card that exists. */
export async function validateTarget(rt: Runtime, state: SessionState, type: QuestionType, input: Record<string, unknown>) {
  const nodeId = text(input, "nodeId", { optional: true })
  const ideaId = text(input, "ideaId", { optional: true })
  if (!PHASE_TYPES[state.phase].includes(type)) {
    throw new Refusal(`type "${type}" is not used in the ${state.phase} phase (use: ${PHASE_TYPES[state.phase].join(", ")}).`)
  }
  if (state.phase === "teach") {
    if (!nodeId) throw new Refusal("teaching questions need the `nodeId` of the plan node they are about.")
    const topic = state.topic ? await rt.vault.readTopic(state.topic) : undefined
    const plan = topicPlan(topic)
    if (!plan) throw new Refusal("there is no plan yet. Present the plan with mathesis_plan_set before teaching.")
    if (!plan.nodes.some((node) => node.id === nodeId)) {
      throw new Refusal(`\`${nodeId}\` is not a node of the plan (${plan.nodes.map((n) => n.id).join(", ")}). Use a plan node, or add it with mathesis_plan_set.`)
    }
  }
  if (state.phase === "review" || state.phase === "practice") {
    if (!ideaId) throw new Refusal("review and practice questions need the `ideaId` of the card they exercise.")
    if (!isSlug(ideaId) || !(await rt.vault.hasIdea(ideaId))) throw new Refusal(`there is no card \`${ideaId}\`.`)
    if (state.phase === "review" && ideaId !== state.currentNode) {
      throw new Refusal(
        state.currentNode
          ? `the card being reviewed is \`${state.currentNode}\`; ask about that card (other cards come when mathesis_review_next serves them).`
          : "call mathesis_review_next first; review questions are about the card it serves.",
      )
    }
  }
  return { ...(nodeId ? { nodeId } : {}), ...(ideaId ? { ideaId } : {}) }
}

/** Commits the question, shows it and waits; returns the text for the agent. */
export async function ask(rt: Runtime, call: CallContext, question: OpenQuestion): Promise<string> {
  const state = call.state!
  const nodeChanged = state.phase === "teach" && question.nodeId && question.nodeId !== state.currentNode
  // Commit before the learner sees anything. Checked and set in one step, so two parallel calls cannot both ask.
  await mutateSession(
    rt.store,
    call.sessionID,
    (current) => {
      const open = current.openQuestion
      if (open && !open.fallback && rt.broker.isOpen(open.questionID)) {
        throw new Refusal(`a question is still open (${open.questionID}). Wait for the learner's answer first.`)
      }
      return {
        openQuestion: question,
        ...(question.kind === "code" ? { exercise: question } : {}),
        ...(nodeChanged ? { currentNode: question.nodeId } : {}),
      }
    },
    rt.now(),
  )
  // Not planUpdated: that opens the side panel, which takes the keyboard from the form that is about to appear.
  if (nodeChanged) rt.events.sessionChanged?.({ sessionID: call.sessionID })
  await call.progress({ status: "waiting for the learner's answer" }).catch(() => {})

  const outcome = await rt.broker.ask(call.sessionID, question, call.signal, question.exercise && rt.vault.exercisePath(question.exercise.id))
  if (outcome.kind === "fallback") {
    await call.progress({ status: "the form could not be shown; asking in the chat" }).catch(() => {})
    await mutateSession(rt.store, call.sessionID, (current) => (current.openQuestion?.questionID === question.questionID ? { openQuestion: { ...question, fallback: true } } : {}), rt.now())
    return fallbackText(rt, question)
  }
  if (outcome.kind === "aborted") {
    await clearOpen(rt, call.sessionID, question.questionID)
    if (question.kind === "code") {
      return `${outcome.cause === "unload" ? "The Mathesis plugin reloaded and closed the form; this was not the learner." : "The exercise was interrupted before the learner submitted."} Their files are safe. Open the exercise again with mathesis_exercise_retry.`
    }
    if (outcome.cause === "unload") {
      return "The Mathesis plugin reloaded and closed the question before the learner answered. This was not the learner, and the form still works: ask the same question again with the same tool."
    }
    return "The question was interrupted before the learner answered."
  }
  if (question.kind === "code" && outcome.answer.status === "answered") await call.progress({ status: "running the tests" }).catch(() => {})
  return recordAnswer(rt, call.sessionID, question, outcome.answer, outcome.elapsedMs, call.signal)
}

function fallbackText(rt: Runtime, question: OpenQuestion): string {
  const choices =
    question.kind === "quiz"
      ? `, choices: ${question.options!.map((o, i) => `"${letter(i)}. ${o}"`).join(", ")}, "I don't know"`
      : question.kind === "code"
        ? `, choices: "My file is saved: run the tests", "I'm stuck"`
        : ", free-form answer"
  const lines = [
    "fallback: true",
    `questionID: ${question.questionID}`,
    "The Mathesis form could not be shown: no Mathesis TUI took the question in time. Start with one short sentence telling the learner the question form could not be shown, so you ask here instead. Do not guess a reason. Then ask the same question another way:",
    "",
    "- If the built-in `question` tool is available, ask ONE form with two questions:",
    `  1. header "Answer", prompt: the question text${choices}`,
    `  2. header "Confidence", choices: ${CONFIDENCE_LEVELS.map((c) => `"${c}%"`).join(", ")}`,
    "  The learner can add their thinking in the free-form field.",
    "- Otherwise write the question in the chat (with the options and a request for a confidence in %) and end your turn.",
    ...(question.kind === "code"
      ? ["", `Tell the learner where the exercise is:\n${exerciseHelp(question, rt.vault.exercisePath(question.exercise!.id))}`, 'Recording "run the tests" runs them; for "I\'m stuck" set dontKnow.']
      : []),
    "",
    "Then record the reply with mathesis_answer_record (same questionID). Do not reveal the answer before that.",
  ]
  return lines.join("\n")
}

/**
 * The learner replied after a fallback (a chat message, or an answer in the built-in question form). Only then may
 * mathesis_answer_record record a reply, so the model cannot answer for the learner.
 */
export async function noteLearnerReply(rt: Runtime, sessionID: string) {
  await mutateSession(
    rt.store,
    sessionID,
    (current) => {
      const open = current.openQuestion
      return open?.fallback && !open.learnerReplied ? { openQuestion: { ...open, learnerReplied: true } } : {}
    },
    rt.now(),
  ).catch(() => {})
}

/** Clears the open question, but only if it is still this one. */
async function clearOpen(rt: Runtime, sessionID: string, questionID: string) {
  await mutateSession(rt.store, sessionID, (current) => (current.openQuestion?.questionID === questionID ? { openQuestion: undefined } : {}), rt.now())
}

/** A learner's text in a session note must not become a heading of the note. */
const inline = (text: string) => text.replace(/^(\s*)(#{1,6}\s)/gm, "$1\\$2")

export async function recordAnswer(
  rt: Runtime,
  sessionID: string,
  question: OpenQuestion,
  answer: LearnerAnswer,
  elapsedMs?: number,
  signal?: AbortSignal,
): Promise<string> {
  let submission: Submission | undefined
  if (question.kind === "code" && answer.status === "answered") {
    submission = await submit(rt, question, signal)
    if (!submission.counted) {
      await clearOpen(rt, sessionID, question.questionID)
      return submission.message
    }
  }
  const run = submission?.counted ? submission.run : undefined
  const now = rt.now()
  if (answer.status === "cancelled") {
    await clearOpen(rt, sessionID, question.questionID)
    // The learner saw the wording, so it counts as asked. In review, a dismissed card is skipped for this session.
    if (question.ideaId && (question.type !== "check" && question.type !== "predict")) {
      await rt.vault.addAskedBefore(question.ideaId, stem(question)).catch(() => {})
    }
    const after = await mutateSession(
      rt.store,
      sessionID,
      (current) =>
        current.phase === "review" && question.ideaId && current.currentNode === question.ideaId
          ? { done: [...(current.done ?? []), question.ideaId], currentNode: undefined }
          : {},
      now,
    )
    if (question.kind === "code" && after.phase !== "review") {
      return "The learner closed the exercise without submitting. Do not grade it. Their files are kept. Ask in one line whether they want a hint, to go on with it (mathesis_exercise_retry), or to leave it."
    }
    return after.phase === "review"
      ? "The learner dismissed the question. The card is skipped for this session (its schedule is unchanged). Ask in one line whether they want to go on, or call mathesis_review_next."
      : "The learner dismissed the question without answering. Do not grade it. Continue from where the learner is: ask what they want, or come back to it later in a fresh situation."
  }
  const record: AnswerRecord = {
    questionID: question.questionID,
    kind: question.kind,
    type: question.type,
    prompt: stem(question),
    ...(question.nodeId ? { nodeId: question.nodeId } : {}),
    ...(question.ideaId ? { ideaId: question.ideaId } : {}),
    status: answer.status,
    ...(answer.status === "dont_know" && question.kind !== "explain" ? { correct: false } : {}),
    ...(answer.status === "answered" && answer.choice !== undefined
      ? { choice: answer.choice, chosen: question.options?.[answer.choice] ?? "", correct: answer.choice === question.correctIndex }
      : {}),
    ...(answer.status === "answered" && answer.text ? { text: answer.text } : {}),
    ...(submission?.counted ? { text: submission.code.slice(0, CODE_KEPT), correct: run!.status === "passed" } : {}),
    ...(question.exercise ? { exercise: { id: question.exercise.id, attempt: question.exercise.attempt, ...(run ? { tests: run.status } : {}) } } : {}),
    ...(answer.status === "answered" && answer.confidence !== undefined ? { confidence: answer.confidence } : {}),
    ...(answer.thinking ? { thinking: answer.thinking } : {}),
    answeredAt: now.toISOString(),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(question.fallback ? { fallback: true } : {}),
  }
  const { fallback: _fallback, learnerReplied: _replied, ...asked } = question
  const state = await mutateSession(
    rt.store,
    sessionID,
    (current) => ({
      // Solved: nothing left to retry. Otherwise the next try is no longer a first one.
      ...(question.exercise ? { exercise: record.correct ? undefined : { ...asked, exercise: { ...question.exercise, attempt: question.exercise.attempt + 1 } } } : {}),
      answers: [...(current.answers ?? []), record].slice(-ANSWERS_KEPT),
      ...(current.openQuestion?.questionID === question.questionID ? { openQuestion: undefined } : {}),
    }),
    now,
  )
  if (state?.topic) {
    await rt.vault
      .appendSession({ sessionID, topic: state.topic, kind: sessionKind(state.phase), date: today(now) }, noteBlock(question, record, now, submission?.counted ? submission.code : undefined))
      .catch(() => {})
  }
  return question.kind === "code" ? codeResult(question, record, state, submission?.counted ? submission : undefined) : resultText(question, record, state)
}

/** How much of a submitted file the session state keeps; the file itself stays in the exercise folder. */
const CODE_KEPT = 4000

/** A question in one line, for the log and the card's "Asked before". */
const stem = (question: OpenQuestion) => (question.exercise ? `Coding exercise: ${clip(question.prompt, 400)}` : question.prompt)

function codeResult(question: OpenQuestion, record: AnswerRecord, state: SessionState | undefined, submission: { code: string; run: TestRun } | undefined): string {
  const { id, attempt, language } = question.exercise!
  return [
    `questionID: ${question.questionID}`,
    `Exercise: \`${id}\`, try ${attempt}`,
    ...(submission
      ? [`Tests: ${TEST_VERDICT[submission.run.status]}`, "Learner's code:", fenced(submission.code, language), "Test output:", fenced(submission.run.output || "(none)")]
      : ['The learner said "I\'m stuck" (a request for help, not a wrong answer). Their file was not run.']),
    ...(record.confidence !== undefined ? [`Confidence that the tests pass: ${record.confidence}%`] : []),
    `Thinking: ${record.thinking ?? "(none)"}`,
    "Your committed solution (do not show it while the learner is still working on the exercise):",
    fenced(question.correctAnswer ?? "", language),
    `Your committed explanation: ${question.explanation}`,
    "",
    codeNextStep(question, record, state),
  ].join("\n")
}

function codeNextStep(question: OpenQuestion, record: AnswerRecord, state: SessionState | undefined): string {
  const id = question.questionID
  const phase = state?.phase
  if (record.correct) {
    const read = "Next: read the code, not only the verdict. Passing tests are evidence, not proof: does it use the idea, or get around it?"
    if (phase === "teach") return `${read} Then create the card with mathesis_idea_upsert (questionID ${id}; \`verdict: "partial"\` if it only half shows the idea) and continue.`
    if (phase === "review") return `${read} Then record it with mathesis_review_grade (questionID ${id}; pass a \`verdict\` only to grade it lower than the tests did).`
    return `${read} Then record it once with mathesis_practice_record (questionID ${id}, the highest hint rung used).`
  }
  const misconception = record.status === "answered" ? " If the failure comes from a wrong model and not from a slip, record it with mathesis_misconception_record." : ""
  const point =
    record.status === "answered"
      ? "find the first break in the code and the output, and decide whether it is a slip (syntax, a typo, an off-by-one) or the idea."
      : "find where they stopped, from their thinking."
  if (phase === "teach") return `Next: ${point} Name the failing case and what the code does there, then stop: which change to make is theirs to find. If the idea itself did not land, repair the idea first, still without the fix. Then open the exercise again with mathesis_exercise_retry.${misconception}`
  if (phase === "review") {
    return record.status === "answered"
      ? `Next: ${point} For a slip, name the failing case in one line and open it once more with mathesis_exercise_retry. Otherwise record the outcome with mathesis_review_grade (questionID ${id}).${misconception}`
      : `Next: the idea did not come. Record it with mathesis_review_grade (questionID ${id}).`
  }
  return `Next: ${point} Give the next hint rung only, then open the exercise again with mathesis_exercise_retry. Record it with mathesis_practice_record (the last questionID) when it is solved or the learner gives up.${misconception}`
}

function choiceText(question: OpenQuestion, index: number | undefined) {
  return index === undefined ? "" : `${letter(index)}. ${question.options?.[index] ?? "?"}`
}

function noteBlock(question: OpenQuestion, record: AnswerRecord, now: Date, code?: string) {
  const target = question.nodeId ? ` · \`${question.nodeId}\`` : question.ideaId ? ` · [${question.ideaId}](../ideas/${question.ideaId}.md)` : ""
  const lines = [`### ${clock(now)} · ${question.type}${target}`, "", `**Question:** ${inline(question.exercise && question.exercise.attempt > 1 ? `${question.exercise.title}, again` : question.prompt)}`]
  if (question.options) lines.push("", ...question.options.map((option, i) => `${letter(i)}. ${inline(option)}`))
  if (question.exercise) {
    const { id, attempt, language } = question.exercise
    lines.push("", `Files: [${id}](../exercises/${id}/exercise.md)`, "", `**Try ${attempt}:** ${record.exercise?.tests ? TEST_VERDICT[record.exercise.tests].toLowerCase() : "stuck"}${record.confidence !== undefined ? ` · confidence ${record.confidence}%` : ""}`)
    if (code) lines.push("", fenced(code, language))
    if (record.thinking) lines.push("", `**Thinking:** ${inline(record.thinking)}`)
    // The note is open to the learner while they work, so the solution waits until theirs passes.
    if (record.correct) lines.push("", "**Committed answer:**", "", fenced(question.correctAnswer ?? "", language), "", inline(question.explanation ?? ""))
    if (record.fallback) lines.push("", "_Recorded by the agent from the learner's reply (no form)._")
    return lines.join("\n")
  }
  const verdict = record.correct === true ? " · correct" : record.correct === false && record.status === "answered" ? " · wrong" : ""
  const given = record.status === "dont_know" ? "I don't know" : question.kind === "quiz" ? choiceText(question, record.choice) : record.text
  lines.push("", `**Answer:** ${inline(given ?? "")}${record.confidence !== undefined ? ` · confidence ${record.confidence}%` : ""}${verdict}`)
  if (record.thinking) lines.push("", `**Thinking:** ${inline(record.thinking)}`)
  const committed = question.kind === "quiz" ? `${choiceText(question, question.correctIndex)}. ${question.explanation ?? ""}` : question.correctAnswer
  lines.push("", `**Committed answer:** ${inline(committed ?? "")}`)
  if (record.fallback) lines.push("", "_Recorded by the agent from the learner's reply (no form)._")
  return lines.join("\n")
}

function resultText(question: OpenQuestion, record: AnswerRecord, state: SessionState | undefined): string {
  const lines = [`questionID: ${question.questionID}`]
  // The learner's thinking may name options by what they saw: the terminal form numbers them, Desktop letters them.
  if (question.options) lines.push(`Options as shown (numbered in the terminal: 1 = A, 2 = B, …): ${question.options.map((_, i) => choiceText(question, i)).join(" | ")}`)
  if (record.status === "dont_know") {
    lines.push('The learner answered "I don\'t know" (a genuine gap, not a wrong answer).')
  } else if (question.kind === "quiz") {
    lines.push(`Verdict: ${record.correct ? "CORRECT" : "WRONG"}`, `Learner chose: ${choiceText(question, record.choice)}`)
  } else {
    lines.push(`Learner's answer: ${record.text}`)
  }
  if (record.confidence !== undefined) lines.push(`Confidence: ${record.confidence}%`)
  lines.push(`Thinking: ${record.thinking ?? "(none)"}`)
  if (question.kind === "quiz") {
    lines.push(`Correct answer: ${choiceText(question, question.correctIndex)}`, `Your committed explanation: ${question.explanation}`)
  } else {
    lines.push(`Your committed answer: ${question.correctAnswer}`, "Grade the learner's answer strictly against it: correct, partial or wrong.")
  }
  lines.push("", nextStep(question, record, state))
  return lines.join("\n")
}

function nextStep(question: OpenQuestion, record: AnswerRecord, state: SessionState | undefined): string {
  const phase = state?.phase
  const passed = record.correct === true || (question.kind === "explain" && record.status === "answered")
  const misconception =
    record.status === "answered" && record.confidence !== undefined && record.confidence >= 70 && record.correct !== true
      ? " If it is wrong with this confidence, it is a committed misconception: record it with mathesis_misconception_record."
      : ""
  switch (question.type) {
    case "predict":
      return "Next: open your teaching by resolving the prediction (what they predicted, what is true, why). Predictions create no card."
    case "check":
      return passed
        ? `Next: if the check passed${question.kind === "explain" ? " (correct or partial by your grading)" : ""}, create the card with mathesis_idea_upsert (questionID ${question.questionID}${question.kind === "explain" ? ", with your verdict" : ""}), then continue.${misconception}`
        : `Next: the step did not land. Diagnose from the thinking, repair, and check again before building on it.${misconception}`
    case "probe": {
      const asked = state?.answers?.filter((a) => a.type === "probe").length ?? 1
      const gap = record.status === "dont_know" ? " The gap is found: do not ask the same thing again in other words." : ""
      return `Next: that was probe question ${asked}.${gap} Ask another only if its answer could change where the lesson starts, the order of the ideas or how one is explained. Otherwise conclude with mathesis_probe_done and name what is untested.${misconception}`
    }
    default:
      return phase === "review"
        ? `Next: record the outcome with mathesis_review_grade (questionID ${question.questionID}).${misconception}`
        : passed
          ? `Next: if the problem is solved, record it once with mathesis_practice_record (questionID ${question.questionID}, the highest hint rung used).${misconception}`
          : `Next: the problem is not finished. "I don't know" or a wrong attempt is a request for help: give the next hint rung only, then pose the next attempt on the same target (a new question). Record the problem with mathesis_practice_record when it is solved or the learner gives up.${misconception}`
  }
}

const TYPE_DESCRIPTION =
  "Required. The question's role: probe (probe phase); predict or check (teach); recall, discrimination or reverse (review); recall, discrimination, reverse or composition (practice)."

/** Models often put `type` inside `answerKey`, so both places are accepted (the schema cannot require either). */
const answerKeyType = { type: schema.enum(ALL_TYPES, "Give `type` at the top level, not here.") }

function questionType(input: Record<string, unknown>): QuestionType {
  const key = (input.answerKey ?? {}) as Record<string, unknown>
  return oneOf({ type: input.type ?? key.type }, "type", ALL_TYPES)
}

const common = {
  type: schema.enum(ALL_TYPES, TYPE_DESCRIPTION),
  nodeId: schema.str("Teach phase: the plan node this question is about (required there)."),
  ideaId: schema.str("Review and practice: the card this question exercises (required there)."),
}

export const questionTools: ToolSpec[] = [
  {
    name: "quiz",
    description:
      "Ask the learner ONE multiple-choice question and wait for the answer. The learner answers in a form with their choice (or \"I don't know\"), a confidence and optional thinking. Commit the answer key before asking: reason out the explanation first, then repeat the correct option's text. The options are shuffled before the learner sees them. The result gives the verdict, the confidence and the thinking.",
    input: schema.object(
      {
        question: schema.str("The question text (Markdown; no LaTeX unless the learner said their app renders it)."),
        options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6, description: "2–6 bare options, no letters and no reasoning in them. Shown in random order, so no option may refer to another." },
        answerKey: schema.object(
          {
            explanation: schema.str("Why the correct option is correct, reasoned out BEFORE naming the option. Refer to options by content, never by letter. Shown to you after the answer."),
            correctOption: schema.str("The correct option, repeated exactly as in `options`. It must be the one the explanation argues for."),
            ...answerKeyType,
          },
          ["explanation", "correctOption"],
        ),
        ...common,
      },
      ["question", "options", "answerKey"],
    ),
    async run(input, call, rt) {
      await refuseWhileOpen(rt, call)
      const state = call.state!
      const prompt = text(input, "question", { max: 4000 })!
      const { options, correctIndex } = readOptions(input, rt.random ?? Math.random)
      const explanation = text((input.answerKey ?? {}) as Record<string, unknown>, "explanation", { max: 4000 })!
      const type = questionType(input)
      const target = await validateTarget(rt, state, type, input)
      return ask(rt, call, {
        questionID: randomUUID(),
        kind: "quiz",
        type,
        prompt,
        options,
        correctIndex,
        explanation,
        ...target,
        askedAt: rt.now().toISOString(),
      })
    },
  },
  {
    name: "explain",
    description:
      "Ask the learner ONE free-recall question and wait for the answer. The learner writes the answer (or leaves it empty for \"I don't know\"), with a confidence and optional thinking. Commit the answer key first: your worked answer with its reasoning. The result gives the learner's words next to your committed answer; grade strictly.",
    input: schema.object(
      {
        question: schema.str("The question text (Markdown; no LaTeX unless the learner said their app renders it)."),
        answerKey: schema.object({ correctAnswer: schema.str("Your committed answer with its reasoning, written BEFORE asking."), ...answerKeyType }, ["correctAnswer"]),
        ...common,
      },
      ["question", "answerKey"],
    ),
    async run(input, call, rt) {
      await refuseWhileOpen(rt, call)
      const state = call.state!
      const prompt = text(input, "question", { max: 4000 })!
      const correctAnswer = text((input.answerKey ?? {}) as Record<string, unknown>, "correctAnswer", { max: 4000 })!
      const type = questionType(input)
      const target = await validateTarget(rt, state, type, input)
      return ask(rt, call, {
        questionID: randomUUID(),
        kind: "explain",
        type,
        prompt,
        correctAnswer,
        ...target,
        askedAt: rt.now().toISOString(),
      })
    },
  },
  {
    name: "answer_record",
    description:
      "Record the learner's reply to a question that fell back (a mathesis_quiz, mathesis_explain or mathesis_exercise result said `fallback: true`) after you asked it with the built-in question tool or in the chat. Only for that open question.",
    input: schema.object(
      {
        questionID: schema.str("The questionID from the fallback result."),
        choiceIndex: { type: "integer", minimum: 0, description: "Multiple choice: 0-based index of the option the learner picked." },
        text: schema.str("Free recall: the learner's answer, verbatim."),
        dontKnow: { type: "boolean", description: "The learner said they don't know, or are stuck. Without it, a coding exercise counts as submitted and its tests run." },
        confidence: { type: "number", minimum: 0, maximum: 100, description: "The learner's confidence in %, if given." },
        thinking: schema.str("The learner's reasoning, verbatim, if given."),
      },
      ["questionID"],
    ),
    async run(input, call, rt) {
      const question = call.state?.openQuestion
      const questionID = text(input, "questionID")
      if (!question || question.questionID !== questionID || !question.fallback) {
        throw new Refusal("there is no fallback question with this questionID. Use it only after a `fallback: true` result.")
      }
      if (!question.learnerReplied) {
        throw new Refusal("the learner has not replied yet. Ask the question (built-in question tool or chat), end your turn, and record their actual reply.")
      }
      const thinking = text(input, "thinking", { optional: true, max: 8000 })
      const given = input.confidence === undefined ? undefined : Number(input.confidence)
      const confidence = given === undefined || !Number.isFinite(given) ? undefined : Math.min(100, Math.max(0, given))
      let answer: LearnerAnswer
      if (input.dontKnow === true) answer = { status: "dont_know", ...(thinking ? { thinking } : {}) }
      else if (question.kind === "quiz") {
        const choice = Number(input.choiceIndex)
        if (!Number.isInteger(choice) || choice < 0 || choice >= question.options!.length) {
          throw new Refusal(`choiceIndex must be 0–${question.options!.length - 1} (or set dontKnow).`)
        }
        answer = { status: "answered", choice, ...(Number.isFinite(confidence) ? { confidence } : {}), ...(thinking ? { thinking } : {}) }
      } else if (question.kind === "code") {
        answer = { status: "answered", ...(confidence !== undefined ? { confidence } : {}), ...(thinking ? { thinking } : {}) }
      } else {
        const reply = text(input, "text", { max: 8000 })!
        answer = { status: "answered", text: reply, ...(Number.isFinite(confidence) ? { confidence } : {}), ...(thinking ? { thinking } : {}) }
      }
      return recordAnswer(rt, call.sessionID, question, answer, undefined, call.signal)
    },
  },
]
