import { describe, expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import { resolveConfig } from "../src/config.ts"

describe("config", () => {
  test("defaults", () => {
    expect(resolveConfig({})).toEqual({ vault: join(homedir(), "mathesis"), notify: true, reviewCap: 20, exercises: true })
  })

  test("options from opencode.jsonc", () => {
    const config = resolveConfig(
      {
        vault: "notes/learn",
        notify: false,
        reviewCap: 5,
        exercises: false,
      },
      "/base",
    )
    expect(config.vault).toBe("/base/notes/learn")
    expect(config.notify).toBe(false)
    expect(config.reviewCap).toBe(5)
    expect(config.exercises).toBe(false)
  })
})
