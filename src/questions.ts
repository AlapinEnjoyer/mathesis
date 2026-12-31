import { homedir } from "node:os"
import { LANGUAGES } from "./exercises.ts"
import type { OpenQuestion } from "./state.ts"

export const DONT_KNOW = "idk"
export const SUBMIT = "submit"
export const CONFIDENCE_LEVELS = [10, 30, 50, 70, 90, 100] as const

/** Form fields as accepted by `client.session.form.create` (a subset of the opencode Form schema). */
export type FormField =
  | {
      key: string
      type: "string"
      title?: string
      description?: string
      required?: boolean
      placeholder?: string
      options?: { value: string; label: string }[]
      custom?: boolean
      when?: { key: string; op: "eq" | "neq"; value: string | number | boolean }[]
    }

export interface FormSpec {
  id: string
  title: string
  fields: FormField[]
  metadata: { questionID: string; mathesis: true }
}

/** Form ids must start with `frm_`; a fixed id per question keeps two TUIs from creating two forms. */
export const formID = (questionID: string) => `frm_mathesis_${questionID.replace(/[^A-Za-z0-9]/g, "")}`

/** Where the learner finds the exercise, for the form and the fallback. `dir` is the exercise's folder. */
export function exerciseHelp(question: OpenQuestion, dir: string): string {
  const language = LANGUAGES[question.exercise!.language]
  const plain = /^[\w@%+=:,./-]+$/.test(dir)
  // `~` keeps the lines short; inside quotes the shell would not expand it.
  const home = homedir()
  const shown = plain && dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir
  const quoted = plain ? shown : `'${dir.replaceAll("'", "'\\''")}'`
  return `File: ${shown}/${language.solutionFile}\nTry the tests yourself: cd ${quoted} && ${language.command}`
}

/** `exerciseDir`: the folder of a coding exercise's files. */
export function buildForm(question: OpenQuestion, exerciseDir = ""): FormSpec {
  const code = question.kind === "code"
  const title = question.prompt
  const answer: FormField = code
    ? {
        key: "answer",
        type: "string",
        title: "Your code",
        description: exerciseHelp(question, exerciseDir),
        required: true,
        custom: false,
        options: [
          { value: SUBMIT, label: "My file is saved: run the tests" },
          { value: DONT_KNOW, label: "I'm stuck" },
        ],
      }
    : question.kind === "quiz"
      ? {
          key: "answer",
          type: "string",
          title: "Answer",
          required: true,
          custom: false,
          options: [
            ...(question.options ?? []).map((label, index) => ({ value: String(index), label })),
            { value: DONT_KNOW, label: "I don't know" },
          ],
        }
      : {
          key: "answer",
          type: "string",
          title: "Answer",
          description: "Leave empty for \"I don't know\".",
          required: false,
          placeholder: "Your answer",
        }
  const answered = [{ key: "answer", op: "neq" as const, value: question.kind === "explain" ? "" : DONT_KNOW }]
  return {
    id: formID(question.questionID),
    title,
    metadata: { questionID: question.questionID, mathesis: true },
    fields: [
      answer,
      {
        key: "confidence",
        type: "string",
        title: "Confidence",
        description: code ? "How likely is it that all tests pass?" : "How likely is it that your answer is right?",
        // Inactive (hidden) fields are never required, so "I don't know" passes. Free recall cannot hide it for a
        // typed "I don't know", so there it stays optional.
        required: question.kind !== "explain",
        custom: false,
        options: CONFIDENCE_LEVELS.map((level) => ({ value: String(level), label: `${level}%` })),
        when: answered,
      },
      {
        key: "thinking",
        type: "string",
        title: "Thinking (optional)",
        description: code ? "Think out loud: why this solution, or where are you stuck?" : "Think out loud: why this answer?",
        required: false,
        placeholder: "Why?",
      },
    ],
  }
}

export type LearnerAnswer =
  | { status: "answered"; choice?: number; text?: string; confidence?: number; thinking?: string }
  | { status: "dont_know"; thinking?: string }
  | { status: "cancelled"; message?: string }

const str = (value: unknown) => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "")

/** Reads a form answer back into a learner answer. Never trusts the client: values are re-checked here. */
export function parseFormAnswer(question: OpenQuestion, raw: Record<string, unknown>): LearnerAnswer {
  const thinking = str(raw.thinking) || undefined
  const answer = str(raw.answer)
  if (question.kind !== "explain") {
    if (answer === DONT_KNOW) return { status: "dont_know", ...(thinking ? { thinking } : {}) }
  }
  if (question.kind === "code") {
    if (answer !== SUBMIT) return { status: "cancelled", message: `invalid answer "${answer}"` }
    return { status: "answered", ...confidenceOf(raw), ...(thinking ? { thinking } : {}) }
  }
  if (question.kind === "quiz") {
    const choice = answer === "" ? Number.NaN : Number(answer)
    if (!Number.isInteger(choice) || choice < 0 || choice >= (question.options?.length ?? 0)) {
      return { status: "cancelled", message: `invalid choice "${answer}"` }
    }
    return { status: "answered", choice, ...confidenceOf(raw), ...(thinking ? { thinking } : {}) }
  }
  if (!answer || /^i (do not|don'?t) know\.?$/i.test(answer)) {
    return { status: "dont_know", ...(thinking ? { thinking } : {}) }
  }
  return { status: "answered", text: answer, ...confidenceOf(raw), ...(thinking ? { thinking } : {}) }
}

function confidenceOf(raw: Record<string, unknown>): { confidence?: number } {
  // An empty value is no confidence, not 0 % (Number("") is 0).
  const given = str(raw.confidence)
  if (!given) return {}
  const value = Number(given)
  return Number.isFinite(value) && value >= 0 && value <= 100 ? { confidence: value } : {}
}
