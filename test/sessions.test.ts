import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { QuestionBroker } from "../src/broker.ts"
import { resolveConfig } from "../src/config.ts"
import type { Runtime } from "../src/runtime.ts"
import { agentFilePath, chooseModel, permissions, setup } from "../src/sessions.ts"
import { memoryStore } from "../src/state.ts"
import { Vault } from "../src/store/vault.ts"

let root: string
let rt: Runtime
const previous = process.env.OPENCODE_CONFIG_DIR

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mathesis-sessions-"))
  process.env.OPENCODE_CONFIG_DIR = join(root, "config")
  rt = {
    config: { ...resolveConfig({}), vault: join(root, "vault") },
    vault: new Vault(join(root, "vault")),
    store: memoryStore(),
    broker: new QuestionBroker({ asked: () => {}, closed: () => {} }),
    prompt: () => "",
    now: () => new Date("2026-10-30T10:00:00Z"),
    events: { planUpdated: () => {}, cardsChanged: () => {} },
  }
})
afterEach(async () => {
  if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
  else process.env.OPENCODE_CONFIG_DIR = previous
  await rm(root, { recursive: true, force: true })
})

const fakeCtx = (models: { providerID: string; id: string }[]) => ({ model: { list: async () => ({ data: models }) } }) as never

describe("setup", () => {
  test("writes the agent file and the vault, and keeps a file the learner made their own", async () => {
    const first = await setup(rt)
    expect(first.created).toBe(true)
    const text = await readFile(agentFilePath(), "utf8")
    expect(text).toContain("mode: primary")
    expect(text).toContain("<!-- mathesis-agent v1 -->")
    expect(text).not.toContain("effect: allow")

    await writeFile(agentFilePath(), "---\ndescription: mine\n---\nMy own agent.\n")
    await setup(rt)
    expect(await readFile(agentFilePath(), "utf8")).toBe("---\ndescription: mine\n---\nMy own agent.\n")
  })

  test("an older Mathesis agent file is updated", async () => {
    await mkdir(join(root, "config", "agents"), { recursive: true })
    await writeFile(agentFilePath(), "<!-- mathesis-agent v0 -->\nold")
    await setup(rt)
    expect(await readFile(agentFilePath(), "utf8")).toContain("<!-- mathesis-agent v1 -->")
  })

  test("permissions deny edits, shell and the opencode API", () => {
    expect(permissions("/v")).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "deny" },
      { action: "opencode_api", resource: "*", effect: "deny" },
    ])
  })
})

describe("chooseModel", () => {
  const current = { providerID: "p", id: "current" }
  const ctx = fakeCtx([current, { providerID: "p", id: "other" }])

  test("the client's model is used when it exists", async () => {
    expect(await chooseModel(ctx, current)).toEqual({ model: current, notice: undefined })
    expect(await chooseModel(ctx)).toEqual({ model: undefined, notice: undefined })
  })

  test("an unknown model falls back to the default model, with a notice", async () => {
    const result = await chooseModel(ctx, { providerID: "p", id: "gone" })
    expect(result.model).toBeUndefined()
    expect(result.notice).toContain("p/gone is not available")
  })
})
