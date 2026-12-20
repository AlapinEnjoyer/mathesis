import { calibration } from "./calibration.ts"
import { topicIdeas, topicPlan, type Runtime } from "./runtime.ts"
import { isDueToday } from "./srs/fsrs.ts"
import { readLog, type LogEntry, type ReviewEntry } from "./store/log.ts"
import { shortGoal, today, type Idea, type Topic } from "./store/vault.ts"

export const FORECAST_DAYS = 14
export const ACTIVITY_DAYS = 30
const DAY = 86_400_000

/** The numbers behind the Desktop overview: what is due, what was done, how well calibrated the learner is. */
export interface Overview {
  cards: number
  due: number
  /** Reviews in the last ACTIVITY_DAYS days, and the share that was not forgotten (rating other than again). */
  reviews: number
  retention?: number
  /** Days in a row, up to today, with at least one review. A day without one yet does not break it. */
  streak: number
  /** Cards due per local day from today; today includes overdue cards. */
  forecast: { day: string; due: number }[]
  /** Answers per local day (checks, reviews, practice), and how many of them were right. */
  activity: { day: string; answers: number; right: number }[]
  calibration: { confidence: number; answers: number; rate: number }[]
  topics: { id: string; goal: string; cards: number; due: number; planned?: number; learned?: number }[]
}

/** Local calendar day `offset` days from `now`. */
const dayAt = (now: Date, offset: number) => today(new Date(now.getTime() + offset * DAY))
/** Whole local days from `from` to `to` (both local calendar days). */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY)

export function buildOverview(now: Date, ideas: readonly Idea[], topics: readonly Topic[], entries: readonly LogEntry[]): Overview {
  const cards = ideas.filter((idea) => idea.srs)
  const start = today(now)

  const forecast = Array.from({ length: FORECAST_DAYS }, (_, i) => ({ day: dayAt(now, i), due: 0 }))
  for (const card of cards) {
    const offset = Math.max(0, daysBetween(start, today(new Date(card.srs!.due))))
    if (offset < FORECAST_DAYS) forecast[offset]!.due += 1
  }

  const answers = entries.filter((entry): entry is ReviewEntry => entry.mode !== "pull")
  const activity = Array.from({ length: ACTIVITY_DAYS }, (_, i) => ({ day: dayAt(now, i - ACTIVITY_DAYS + 1), answers: 0, right: 0 }))
  const index = new Map(activity.map((row, i) => [row.day, i]))
  for (const entry of answers) {
    const row = activity[index.get(today(new Date(entry.ts))) ?? -1]
    if (!row) continue
    row.answers += 1
    if (entry.correct === true) row.right += 1
  }

  const since = now.getTime() - ACTIVITY_DAYS * DAY
  const reviews = answers.filter((entry) => entry.mode === "review" && Date.parse(entry.ts) >= since)
  const reviewDays = new Set(answers.filter((entry) => entry.mode === "review").map((entry) => today(new Date(entry.ts))))
  let streak = 0
  for (let offset = reviewDays.has(start) ? 0 : 1; reviewDays.has(dayAt(now, -offset)); offset++) streak++

  return {
    cards: cards.length,
    due: cards.filter((card) => isDueToday(card.srs, now)).length,
    reviews: reviews.length,
    ...(reviews.length ? { retention: reviews.filter((entry) => entry.rating !== "again").length / reviews.length } : {}),
    streak,
    forecast,
    activity,
    calibration: calibration(entries)
      .map((row) => ({ confidence: row.confidence, answers: row.answers, rate: row.right / row.answers }))
      .sort((a, b) => a.confidence - b.confidence),
    topics: topics.map((topic) => {
      const own = topicIdeas(topic, ideas)
      const plan = topicPlan(topic)
      const held = new Set(own.filter((idea) => idea.srs).map((idea) => idea.id))
      return {
        id: topic.id,
        goal: shortGoal(topic.goal),
        cards: own.filter((idea) => idea.srs).length,
        due: own.filter((idea) => isDueToday(idea.srs, now)).length,
        ...(plan ? { planned: plan.nodes.length, learned: plan.nodes.filter((node) => held.has(node.id)).length } : {}),
      }
    }),
  }
}

export async function overview(rt: Runtime): Promise<Overview> {
  const [{ ideas }, { topics }, { entries }] = await Promise.all([rt.vault.listIdeas(), rt.vault.listTopics(), readLog(rt.vault.logPath)])
  return buildOverview(rt.now(), ideas, topics, entries)
}
