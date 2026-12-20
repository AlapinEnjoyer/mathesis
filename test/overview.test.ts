import { describe, expect, test } from "bun:test"
import { ACTIVITY_DAYS, buildOverview, FORECAST_DAYS } from "../src/overview.ts"
import type { LogEntry } from "../src/store/log.ts"
import type { Idea, Topic } from "../src/store/vault.ts"

// Local noon, so local-day arithmetic does not depend on the machine's time zone.
const now = new Date(2026, 11, 20, 12)
const at = (days: number, hour = 12) => new Date(2026, 11, 20 + days, hour).toISOString()

const idea = (id: string, dueInDays?: number, extra: Partial<Idea> = {}): Idea =>
  ({
    id,
    topic: "t",
    kind: "proposition",
    requires: [],
    about: [],
    claim: "",
    why: "",
    picture: "",
    misconceptions: "",
    askedBefore: [],
    ...(dueInDays === undefined ? {} : { srs: { state: "review", due: at(dueInDays, 9), stability: 5, difficulty: 5, reps: 1, lapses: 0 } }),
    ...extra,
  }) as Idea

const review = (days: number, extra: Record<string, unknown> = {}): LogEntry =>
  ({ ts: at(days), ideaId: "a", mode: "review", scheduled: true, correct: true, rating: "good", ...extra }) as LogEntry

describe("buildOverview", () => {
  test("forecast counts cards per local day; overdue cards count today; later ones are left out", () => {
    const o = buildOverview(now, [idea("a", -3), idea("b", 0), idea("c", 2), idea("d", 40), idea("e")], [], [])
    expect(o.cards).toBe(4)
    expect(o.due).toBe(2)
    expect(o.forecast).toHaveLength(FORECAST_DAYS)
    expect(o.forecast[0]).toEqual({ day: "2026-12-20", due: 2 })
    expect(o.forecast[2]).toEqual({ day: "2026-12-22", due: 1 })
    expect(o.forecast.reduce((sum, row) => sum + row.due, 0)).toBe(3)
  })

  test("activity per day, retention over reviews only, and pulls are ignored", () => {
    const o = buildOverview(now, [], [], [
      review(0),
      review(0, { correct: false, rating: "again" }),
      review(-1, { mode: "teach", rating: "good" }),
      review(-40),
      { ts: at(0), ideaId: "a", mode: "pull", cause: "b" },
    ])
    expect(o.activity).toHaveLength(ACTIVITY_DAYS)
    expect(o.activity.at(-1)).toEqual({ day: "2026-12-20", answers: 2, right: 1 })
    expect(o.activity.at(-2)).toEqual({ day: "2026-12-19", answers: 1, right: 1 })
    expect(o.reviews).toBe(2)
    expect(o.retention).toBe(0.5)
  })

  test("the streak counts review days up to today, and a day without a review yet does not break it", () => {
    expect(buildOverview(now, [], [], [review(0), review(-1), review(-2), review(-4)]).streak).toBe(3)
    expect(buildOverview(now, [], [], [review(-1), review(-2)]).streak).toBe(2)
    expect(buildOverview(now, [], [], [review(-2)]).streak).toBe(0)
    expect(buildOverview(now, [], [], []).retention).toBeUndefined()
  })

  test("calibration rates by stated confidence, and topics count their cards and plan progress", () => {
    const topic: Topic = {
      id: "t",
      goal: "how hash maps handle collisions",
      data: { plan: { nodes: [{ id: "a", title: "A" }, { id: "x", title: "X" }], edges: [] } },
      ideas: ["a"],
    }
    const o = buildOverview(now, [idea("a", 0)], [topic], [review(0, { confidence: 90 }), review(0, { confidence: 90, correct: false }), review(0, { confidence: 30 })])
    expect(o.calibration).toEqual([
      { confidence: 30, answers: 1, rate: 1 },
      { confidence: 90, answers: 2, rate: 0.5 },
    ])
    expect(o.topics).toEqual([{ id: "t", goal: "how hash maps handle collisions", cards: 1, due: 1, planned: 2, learned: 1 }])
  })
})
