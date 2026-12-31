import { dueLabel, type Runtime } from "../runtime.ts"
import { endOfDay } from "../srs/fsrs.ts"
import { clip, type LogEntry, type ReviewEntry } from "../store/log.ts"
import { today, type Idea } from "../store/vault.ts"

export const firstLine = (value: string) => value.split("\n").find((line) => line.trim())?.trim() ?? ""

/** A local calendar date for people ("2026-11-04"). */
export const localDay = (value: string | Date) => today(new Date(value))

/** The learner's latest logged answers about a card, newest first, one line each. */
export function lastAttempts(entries: readonly LogEntry[], ideaId: string, count: number): string[] {
  return entries
    .filter((entry): entry is ReviewEntry => entry.mode !== "pull" && entry.ideaId === ideaId)
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
    .slice(0, count)
    .map((entry) => {
      const verdict = entry.dontKnow ? "I don't know" : entry.correct === true ? "right" : entry.correct === "partial" ? "partly right" : "wrong"
      const hints = entry.hints && entry.hints !== "none" ? `, hint ${entry.hints}` : ""
      const parts = [`- ${localDay(entry.ts)}, ${entry.type ?? entry.mode}: ${verdict}${entry.confidence !== undefined ? `, ${entry.confidence}% sure` : ""}${hints}${entry.exercise ? `, coding exercise, try ${entry.attempt ?? 1}` : ""}.`]
      const stem = clip(entry.questionStem, 160)
      const answer = clip(entry.answer, 300)
      const thinking = clip(entry.thinking, 300)
      if (stem) parts.push(`Asked: "${stem}"`)
      if (answer) parts.push(`Answered: "${answer}"`)
      if (thinking) parts.push(`Thinking: "${thinking}"`)
      return parts.join(" ")
    })
}

/**
 * Everything an agent needs to write a new question about a card: claim, why, the wrong model, foundations, the
 * learner's last attempts (from the log `entries`) and the question stems used so far.
 */
export async function cardDetail(
  rt: Runtime,
  idea: Idea,
  entries: readonly LogEntry[],
  options: { askedBefore?: number; attempts?: number } = {},
): Promise<string[]> {
  const misconception = idea.kind === "misconception"
  const foundations: string[] = []
  for (const id of misconception ? idea.about : idea.requires) {
    const other = await rt.vault.readIdea(id).catch(() => undefined)
    if (other) foundations.push(`- \`${id}\`: ${firstLine(other.claim)}`)
  }
  const attempts = lastAttempts(entries, idea.id, options.attempts ?? 3)
  const stems = idea.askedBefore.slice(-(options.askedBefore ?? idea.askedBefore.length))
  return [
    misconception ? "### The right model" : "### Claim",
    idea.claim || "(empty)",
    ...(idea.why ? ["", "### Why", idea.why] : []),
    // The learner sees the terminal, not this mermaid: redraw it as a Unicode diagram if a question or correction needs it.
    ...(idea.picture.trim() ? ["", "### Picture (mermaid in the note; redraw as a Unicode diagram if you show it)", idea.picture] : []),
    ...(idea.misconceptions ? ["", misconception ? "### The wrong model" : "### Known misconceptions", idea.misconceptions] : []),
    ...(foundations.length ? ["", misconception ? "### Ideas it corrupts" : "### Builds on", ...foundations] : []),
    ...(attempts.length ? ["", "### Last attempts, newest first (how they reasoned then, not proof of what they know now)", ...attempts] : []),
    "",
    "### Asked before (write a NEW question; do not reuse this wording)",
    ...(stems.length ? stems.map((stem) => `- ${stem}`) : ["(nothing yet)"]),
  ]
}

/** "due today", "overdue by 3 d", or "due later today" for a card due within the learner's day. */
export function dueText(idea: Idea, now: Date): string {
  const due = idea.srs ? new Date(idea.srs.due) : undefined
  if (due && due > now && due <= endOfDay(now)) return "due later today"
  return dueLabel(idea, now)
}
