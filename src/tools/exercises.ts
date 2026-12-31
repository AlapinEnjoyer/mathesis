import { randomUUID } from "node:crypto"
import { access } from "node:fs/promises"
import { join } from "node:path"
import { exerciseFiles, LANGUAGE_IDS, LANGUAGES, runTests, writeFiles, type ExerciseCode } from "../exercises.ts"
import { Refusal, type Runtime } from "../runtime.ts"
import type { Exercise, OpenQuestion } from "../state.ts"
import type { QuestionType } from "../store/log.ts"
import { oneOf, schema, text, type CallContext, type ToolSpec } from "./define.ts"
import { ask, validateTarget } from "./questions.ts"
import { fenced } from "./submission.ts"
import { refuseWhileOpen } from "./topics.ts"

const TYPES = ["check", "recall", "discrimination", "reverse", "composition"] as const satisfies readonly QuestionType[]

function requireEnabled(rt: Runtime) {
  if (!rt.config.exercises) throw new Refusal("the learner turned coding exercises off (option `exercises`). Use mathesis_quiz or mathesis_explain, and do not ask for this again.")
}

/** Models like to wrap code in a fence, which would end up in the file. */
function codeText(input: Record<string, unknown>, key: string, max: number): string {
  const value = text(input, key, { max })!
  return /^(`{3,})[^\n`]*\n([\s\S]*?)\n?\1$/.exec(value)?.[2] ?? value
}

/** The exercise must be solvable and must test something: the model's solution passes, the starter does not. */
async function verify(rt: Runtime, code: ExerciseCode, solution: string, signal: AbortSignal) {
  const run = rt.runTests ?? runTests
  const label = LANGUAGES[code.language].label
  const [solved, untouched] = await Promise.all([run(code, solution, signal), run(code, code.starter, signal)])
  if (solved.status === "error" || untouched.status === "error") {
    const { output } = solved.status === "error" ? solved : untouched
    throw new Refusal(`${label} tests cannot run on the learner's machine:\n${fenced(output)}\nDo not try to fix this yourself. Ask with mathesis_quiz or mathesis_explain instead, and tell the learner in one sentence what is missing.`)
  }
  if (solved.status !== "passed") {
    throw new Refusal(`your own solution does not pass your tests (${solved.status}). The learner has seen nothing yet. Fix whichever is wrong and call the tool again:\n${fenced(solved.output)}`)
  }
  if (untouched.status === "passed") {
    throw new Refusal("the starter code already passes the tests, so they test nothing. The learner has seen nothing yet. Leave the work out of the starter, or test what is missing in it.")
  }
}

function note(title: string, statement: string, code: ExerciseCode) {
  const language = LANGUAGES[code.language]
  return [`# ${title}`, "", statement, "", "## Work on it", "", `Edit \`${language.solutionFile}\`. Run the tests in this folder:`, "", fenced(language.command, "sh"), "", "Then submit in the Mathesis question form."].join("\n")
}

async function pose(rt: Runtime, call: CallContext, question: OpenQuestion) {
  return ask(rt, call, { ...question, questionID: randomUUID(), askedAt: rt.now().toISOString() })
}

export const exerciseTools: ToolSpec[] = [
  {
    name: "exercise",
    description:
      "Give the learner ONE coding exercise and wait until they submit. Mathesis writes the starter code and the tests to a folder in the vault; the learner solves it in their own editor, may run the tests themselves, and submits in a form. Mathesis first runs your tests against your solution (must pass) and against the starter (must fail), so a broken exercise is refused before the learner sees it. The result gives the learner's code, the test output, their confidence and their thinking.",
    input: schema.object(
      {
        title: schema.str("A short name for the exercise, e.g. \"Longest unique substring\". Shown to the learner: do not name the idea it tests in review or practice."),
        task: schema.str("What to write, in Markdown: the behaviour, the constraints and one or two examples of input and output. Everything the tests check must follow from it."),
        code: schema.object(
          {
            language: schema.enum(LANGUAGE_IDS, "The language."),
            starter: schema.str("The file the learner starts from (`solution.py`, or `src/lib.rs` for Rust): the signatures the tests call, with the work left out (Python: `raise NotImplementedError`, Rust: `todo!()`), or the broken code to repair. No hints in comments."),
            tests: schema.str("The complete test file, standard library only. Python: `unittest` with `from solution import ...`. Rust: `use solution::*;` and `#[test]` functions; the items they use are `pub`. Give each test a name that says what it checks. Fast and deterministic, no network, no files."),
          },
          ["language", "starter", "tests"],
        ),
        answerKey: schema.object(
          {
            explanation: schema.str("The idea the exercise turns on, and the wrong models its tests catch."),
            solution: schema.str("Your complete solution file. It is run against the tests before the learner sees the exercise."),
          },
          ["explanation", "solution"],
        ),
        type: schema.enum(TYPES, "The question's role: check (teach); recall, discrimination or reverse (review); recall, discrimination, reverse or composition (practice)."),
        nodeId: schema.str("Teach phase: the plan node this exercise is about (required there)."),
        ideaId: schema.str("Review and practice: the card this exercise exercises (required there)."),
      },
      ["title", "task", "code", "answerKey", "type"],
    ),
    async run(input, call, rt) {
      requireEnabled(rt)
      await refuseWhileOpen(rt, call)
      const state = call.state!
      const title = text(input, "title", { max: 100 })!.replace(/\s+/g, " ")
      const task = text(input, "task", { max: 4000 })!
      const given = (input.code ?? {}) as Record<string, unknown>
      const code: ExerciseCode = { language: oneOf(given, "language", LANGUAGE_IDS), starter: codeText(given, "starter", 8000), tests: codeText(given, "tests", 16_000) }
      const key = (input.answerKey ?? {}) as Record<string, unknown>
      const solution = codeText(key, "solution", 8000)
      const explanation = text(key, "explanation", { max: 4000 })!
      const type = oneOf(input, "type", TYPES)
      const target = await validateTarget(rt, state, type, input)

      await call.progress({ status: "checking the exercise" }).catch(() => {})
      await verify(rt, code, solution, call.signal)
      // An all-topics review or practice has no topic; the exercise then belongs to its card's topic.
      const topic = state.topic ?? (target.ideaId ? (await rt.vault.readIdea(target.ideaId))?.topic : undefined)
      const id = await rt.vault.createExercise({ title, ...(topic ? { topic } : {}), note: note(title, task, code), files: exerciseFiles(code) }, rt.now())
      const exercise: Exercise = { ...code, id, title, attempt: 1 }
      return pose(rt, call, { questionID: "", kind: "code", type, prompt: `${title} (${LANGUAGES[code.language].label})\n\n${task}`, exercise, correctAnswer: solution, explanation, ...target, askedAt: "" })
    },
  },
  {
    name: "exercise_retry",
    description:
      "Open the last unsolved coding exercise again, with the learner's file as they left it, and wait for the next submission. Use it after your feedback or hint on a failed attempt, or when the form was closed. Takes no arguments.",
    input: schema.object({}),
    async run(_input, call, rt) {
      requireEnabled(rt)
      await refuseWhileOpen(rt, call)
      const state = call.state!
      const last = state.exercise
      if (!last?.exercise) throw new Refusal("there is no unsolved coding exercise in this session. Pose one with mathesis_exercise.")
      const used = state.answers?.find((answer) => answer.exercise?.id === last.exercise!.id && answer.usedBy)
      if (used) throw new Refusal(`that exercise is already concluded (${used.usedBy}). Pose a new one instead.`)
      await validateTarget(rt, state, last.type, last)
      // A learner who deleted or renamed a file gets it back; what is there stays as it is.
      const dir = rt.vault.exercisePath(last.exercise.id)
      for (const [name, content] of Object.entries(exerciseFiles(last.exercise))) {
        if (!(await access(join(dir, name)).then(() => true, () => false))) await writeFiles(dir, { [name]: content })
      }
      return pose(rt, call, last)
    },
  },
]
