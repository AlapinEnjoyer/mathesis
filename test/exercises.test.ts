import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { QuestionBroker } from "../src/broker.ts"
import { resolveConfig } from "../src/config.ts"
import { runTests, sandboxed, type ExerciseCode, type TestRun } from "../src/exercises.ts"
import { exerciseHelp, type FormSpec } from "../src/questions.ts"
import type { Runtime } from "../src/runtime.ts"
import { review as fsrsReview } from "../src/srs/fsrs.ts"
import { getSession, memoryStore, setPhase, type OpenQuestion } from "../src/state.ts"
import { readLog } from "../src/store/log.ts"
import { Vault } from "../src/store/vault.ts"
import { lastAttempts } from "../src/tools/cards.ts"
import { runTool, type ToolSpec } from "../src/tools/define.ts"
import { exerciseTools } from "../src/tools/exercises.ts"
import { practiceTools } from "../src/tools/practice.ts"
import { noteLearnerReply, questionTools } from "../src/tools/questions.ts"
import { reviewTools } from "../src/tools/review.ts"
import { teachTools } from "../src/tools/teach.ts"

const SANDBOX = await sandboxed()
const has = (program: string) => Bun.spawnSync(["sh", "-c", `${program} --version`], { stdout: "ignore", stderr: "ignore" }).exitCode === 0

const python = (tests: string): ExerciseCode => ({
  language: "python",
  starter: "def square(x):\n    raise NotImplementedError\n",
  tests: `import unittest\nfrom solution import square\n\nclass Square(unittest.TestCase):\n${tests.replace(/^/gm, "    ")}\n`,
})
const PYTHON = python("def test_negative(self):\n    self.assertEqual(square(-3), 9)")

describe.skipIf(!has("python3"))("running Python tests", () => {
  test("passes, fails with the test's output, and hides the temporary folder", async () => {
    expect(await runTests(PYTHON, "def square(x):\n    return x * x\n")).toMatchObject({ status: "passed" })
    const failed = await runTests(PYTHON, "def square(x):\n    return x + x\n")
    expect(failed.status).toBe("failed")
    expect(failed.output).toContain("test_negative")
    expect(failed.output).toContain("-6 != 9")
    expect(failed.output).not.toContain("mathesis-run-")
  })

  test("the learner's code sees no secrets of opencode's environment", async () => {
    process.env.MATHESIS_TEST_API_KEY = "secret"
    try {
      const run = await runTests(PYTHON, "import os\nprint('KEY', os.environ.get('MATHESIS_TEST_API_KEY'))\ndef square(x):\n    return x * x\n")
      expect(run.output).toContain("KEY None")
    } finally {
      delete process.env.MATHESIS_TEST_API_KEY
    }
  })

  test("an abort stops the run", async () => {
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 300)
    const started = Date.now()
    expect(runTests(PYTHON, "while True:\n    pass\n", stop.signal)).rejects.toThrow()
    await Bun.sleep(1000)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  test.skipIf(!SANDBOX)("in the macOS sandbox: no writes outside the run, no network", async () => {
    const target = join(homedir(), `.mathesis-sandbox-test-${process.pid}`)
    const code = [
      "import socket",
      `try:\n    open(${JSON.stringify(target)}, 'w')\n    print('WROTE')\nexcept PermissionError:\n    print('NO WRITE')`,
      "try:\n    socket.create_connection(('127.0.0.1', 9), timeout=2)\n    print('CONNECTED')\nexcept PermissionError:\n    print('NO NETWORK')",
      "open('scratch.txt', 'w').write('fine')",
      "def square(x):\n    return x * x",
    ].join("\n")
    const run = await runTests(PYTHON, code)
    expect(run.output).toContain("NO WRITE")
    expect(run.output).toContain("NO NETWORK")
    expect(run.status).toBe("passed")
    expect(await access(target).then(() => true, () => false)).toBe(false)
  })
})

describe.skipIf(!has("cargo"))("running Rust tests", () => {
  const RUST: ExerciseCode = {
    language: "rust",
    starter: "pub fn first_word(s: &str) -> &str {\n    todo!()\n}\n",
    tests: 'use solution::*;\n\n#[test]\nfn stops_at_the_space() {\n    assert_eq!(first_word("hello world"), "hello");\n}\n',
  }
  test("passes, and a compile error is a failure with the compiler's message", async () => {
    const [passed, moved] = await Promise.all([
      runTests(RUST, "pub fn first_word(s: &str) -> &str {\n    s.split(' ').next().unwrap_or(s)\n}\n"),
      runTests(RUST, "pub fn first_word(s: &str) -> &str {\n    let owned = s.to_string();\n    &owned\n}\n"),
    ])
    expect(passed.status).toBe("passed")
    expect(moved.status).toBe("failed")
    expect(moved.output).toContain("E0515")
  }, 60_000)
})

// The tools, with a fake test runner: a solution passes when it contains "RIGHT".

const tools = new Map([...questionTools, ...exerciseTools, ...teachTools, ...reviewTools, ...practiceTools].map((t) => [t.name, t] as [string, ToolSpec]))
const SESSION = "ses_test"
let root: string
let rt: Runtime
let clock: Date
let forms: FormSpec[]
/** What the learner does when the form opens: maybe edit the file, then answer. Without it, no TUI takes the question. */
let learner: ((form: FormSpec) => Promise<Record<string, unknown>>) | undefined
let runs: TestRun | undefined
let events: string[]

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mathesis-exercise-"))
  clock = new Date("2026-10-30T10:00:00.000Z")
  forms = []
  learner = undefined
  runs = undefined
  events = []
  const broker: QuestionBroker = new QuestionBroker(
    {
      asked: ({ questionID }) => {
        if (!learner) return
        const claim = broker.claim(questionID)
        broker.shown(claim.form!.id)
        forms.push(claim.form!)
        void learner(claim.form!).then((answer) => broker.formReplied(claim.form!.id, answer))
      },
      closed: () => {},
    },
    { claimTimeoutMs: 20 },
  )
  rt = {
    config: { ...resolveConfig({}), vault: root },
    vault: new Vault(root),
    store: memoryStore(),
    broker,
    prompt: () => "",
    now: () => clock,
    runTests: async (_code, solution) => runs ?? { status: solution.includes("RIGHT") ? "passed" : "failed", output: `ran: ${solution.trim()}` },
    events: { planUpdated: () => events.push("plan"), cardsChanged: () => {}, sessionChanged: () => events.push("session") },
  }
  await rt.vault.ensure()
})
afterEach(async () => rm(root, { recursive: true, force: true }))

const call = (name: string, input: Record<string, unknown> = {}) =>
  runTool(tools.get(name)!, rt, input, { sessionID: SESSION, signal: new AbortController().signal, progress: async () => {} })
const idOf = (result: string) => /questionID: (\S+)/.exec(result)![1]!
const state = async () => (await getSession(rt.store, SESSION))!
const EXERCISE = "2026-10-30-word-count"
const file = () => join(root, "exercises", EXERCISE, "solution.py")
/** The learner saves `code` and submits. */
const writes = (code: string, extra: Record<string, unknown> = {}) => async () => {
  await writeFile(file(), code)
  return { answer: "submit", confidence: "90", thinking: "a dict", ...extra }
}
const exercise = (extra: Record<string, unknown> = {}) => ({
  title: "Word count",
  task: "Count the words.",
  code: { language: "python", starter: "def count(words): ...", tests: "the tests" },
  answerKey: { explanation: "a map from word to count", solution: "RIGHT model solution" },
  type: "check",
  nodeId: "hash-map",
  ...extra,
})

async function teach() {
  await rt.vault.updateTopic("maps", { goal: "maps" }, clock)
  await setPhase(rt.store, SESSION, "teach", { topic: "maps" }, clock)
  await call("plan_set", { mermaid: 'graph TD\n  hash-map["Hash map"]' })
}
async function holds(id: string, phase: "review" | "practice") {
  await rt.vault.upsertIdea({ id, topic: "maps", claim: "c", why: "w", srs: fsrsReview(undefined, "good", new Date(clock.getTime() - 30 * 86_400_000)) }, clock)
  await setPhase(rt.store, SESSION, phase, {}, clock)
}

describe("a coding exercise in teaching", () => {
  beforeEach(teach)

  test("writes the files, points the learner to them, and a pass creates the card", async () => {
    events = []
    let before: string[] = []
    learner = async () => {
      before = [...events]
      return writes("RIGHT by the learner\n# a comment\n")()
    }
    const result = await call("exercise", exercise())
    // The step changed: the panel refreshes, but must not open over the form (planUpdated does that).
    expect(before).toEqual(["session"])
    expect((await readdir(join(root, "exercises", EXERCISE))).sort()).toEqual(["exercise.md", "solution.py", "test_solution.py"])
    expect(await readFile(join(root, "exercises", EXERCISE, "exercise.md"), "utf8")).toContain("topic: maps")
    expect(forms[0]!.title).toContain("Count the words.")
    expect(forms[0]!.fields[0]!.description).toContain(file())
    expect(forms[0]!.fields[0]!.description).toContain("python3 -m unittest test_solution")
    expect(JSON.stringify(forms[0])).not.toContain("model solution")

    expect(result).toContain("ALL TESTS PASSED")
    expect(result).toContain("RIGHT by the learner")
    expect(result).toContain("Thinking: a dict")
    expect((await state()).exercise).toBeUndefined()
    expect(await call("exercise_retry")).toContain("no unsolved coding exercise")

    expect(await call("idea_upsert", { questionID: idOf(result), claim: "c", why: "w" })).toContain("rated easy")
    const { entries } = await readLog(rt.vault.logPath)
    expect(entries[0]).toMatchObject({ exercise: EXERCISE, attempt: 1, correct: true, answer: "RIGHT by the learner # a comment" })
    expect(lastAttempts(entries, "hash-map", 1)[0]).toContain("coding exercise, try 1")
    expect((await rt.vault.readIdea("hash-map"))?.askedBefore).toEqual(["Coding exercise: Word count (Python) Count the words."])
    const note = await readFile(join(root, "sessions", "2026-10-30-maps-learn.md"), "utf8")
    expect(note).toContain(`Files: [${EXERCISE}](../exercises/${EXERCISE}/exercise.md)`)
    expect(note).toContain("\n# a comment\n")
    expect(note).toContain("RIGHT model solution")
  })

  test("a failed try keeps the learner's file; solved on the second try is rated lower", async () => {
    learner = writes("wrong code")
    const first = await call("exercise", exercise())
    expect(first).toContain("TESTS FAILED")
    expect(first).toContain("ran: wrong code")
    expect(first).toContain("mathesis_exercise_retry")
    expect(await readFile(join(root, "sessions", "2026-10-30-maps-learn.md"), "utf8")).not.toContain("model solution")
    expect(await call("idea_upsert", { questionID: idOf(first), claim: "c", why: "w" })).toContain("did not pass")

    let seen = ""
    learner = async () => {
      seen = await readFile(file(), "utf8")
      return writes("RIGHT now")()
    }
    const second = await call("exercise_retry")
    expect(seen).toBe("wrong code")
    expect(second).toContain("try 2")
    expect(await call("idea_upsert", { questionID: idOf(first), claim: "c", why: "w" })).toContain("an earlier try")
    expect(await call("idea_upsert", { questionID: idOf(second), claim: "c", why: "w" })).toContain("rated hard")
  })

  test("an exercise that does not work never reaches the learner", async () => {
    learner = writes("RIGHT")
    expect(await call("exercise", exercise({ answerKey: { explanation: "e", solution: "broken" } }))).toContain("your own solution does not pass")
    expect(await call("exercise", exercise({ code: { language: "python", starter: "RIGHT already", tests: "t" } }))).toContain("already passes the tests")
    runs = { status: "error", output: "cargo is not installed" }
    expect(await call("exercise", exercise())).toContain("cannot run on the learner's machine")
    expect(await call("exercise", exercise({ type: "predict" }))).toStartWith("Refused:")
    expect(await call("exercise", exercise({ nodeId: "nope" }))).toContain("not a node of the plan")
    expect(forms).toEqual([])
    expect(await readdir(root)).not.toContain("exercises")
  })

  test("an unsaved or missing file is not an attempt", async () => {
    learner = async () => ({ answer: "submit", confidence: "90" })
    expect(await call("exercise", exercise())).toContain("still holds the starter code")
    learner = async () => {
      await rm(file())
      return { answer: "submit", confidence: "90" }
    }
    expect(await call("exercise_retry")).toContain("does not exist any more")
    expect((await state()).answers).toBeUndefined()
    learner = writes("RIGHT")
    expect(await call("exercise_retry")).toContain("try 1")
  })

  test("code wrapped in a fence is unwrapped", async () => {
    learner = writes("RIGHT")
    await call("exercise", exercise({ code: { language: "python", starter: "```python\ndef count(words):\n    pass\n```", tests: "t" } }))
    expect((await state()).answers).toHaveLength(1)
    expect(await readFile(join(root, "exercises", EXERCISE, "test_solution.py"), "utf8")).toBe("t\n")
  })

  test("without a form, the agent asks and answer_record runs the tests", async () => {
    const asked = await call("exercise", exercise())
    expect(asked).toContain("fallback: true")
    expect(asked).toContain(file())
    await writeFile(file(), "RIGHT")
    await noteLearnerReply(rt, SESSION)
    expect(await call("answer_record", { questionID: idOf(asked), confidence: 70 })).toContain("ALL TESTS PASSED")
  })

  test("the learner can turn exercises off", async () => {
    rt.config.exercises = false
    expect(await call("exercise", exercise())).toContain("turned coding exercises off")
  })
})

test("the form shows a short path, and quotes one the shell would split", () => {
  const question = { exercise: { language: "rust" } } as OpenQuestion
  expect(exerciseHelp(question, join(homedir(), "mathesis/exercises/x"))).toBe("File: ~/mathesis/exercises/x/src/lib.rs\nTry the tests yourself: cd ~/mathesis/exercises/x && cargo test")
  expect(exerciseHelp(question, join(homedir(), "my notes/x"))).toContain(`cd '${homedir()}/my notes/x' && cargo test`)
})

describe("a coding exercise in review and practice", () => {
  test("review: stuck is a lapse, and a graded exercise cannot be reopened", async () => {
    await holds("hash-map", "review")
    await call("review_next")
    learner = async () => ({ answer: "idk", thinking: "no idea" })
    const result = await call("exercise", exercise({ type: "recall", ideaId: "hash-map", nodeId: undefined }))
    expect(result).toContain("I'm stuck")
    expect(await call("review_grade", { questionID: idOf(result) })).toContain("Rated again (a lapse)")
    expect(await call("exercise_retry")).toContain("already concluded")
    expect(await readFile(join(root, "exercises", EXERCISE, "exercise.md"), "utf8")).toContain("topic: maps")
  })

  test("review: a verdict can lower passing code, never raise failing code", async () => {
    await holds("hash-map", "review")
    await call("review_next")
    learner = writes("RIGHT but hard-coded")
    const passed = await call("exercise", exercise({ type: "recall", ideaId: "hash-map", nodeId: undefined }))
    expect(await call("review_grade", { questionID: idOf(passed), verdict: "partial" })).toContain("Rated hard")

    await holds("array", "review")
    await call("review_next")
    learner = async () => {
      await writeFile(join(root, "exercises", `${EXERCISE}-2`, "solution.py"), "nope")
      return { answer: "submit", confidence: "50" }
    }
    const failed = await call("exercise", exercise({ type: "recall", ideaId: "array", nodeId: undefined }))
    expect(await call("review_grade", { questionID: idOf(failed), verdict: "correct" })).toContain("Rated again")
  })

  test("practice: hint, retry on the same exercise, recorded once as solved with the hint", async () => {
    await holds("hash-map", "practice")
    learner = async () => ({ answer: "idk" })
    const stuck = await call("exercise", exercise({ type: "composition", ideaId: "hash-map", nodeId: undefined }))
    expect(stuck).toContain("next hint rung only")
    learner = writes("RIGHT")
    const solved = await call("exercise_retry")
    expect(solved).toContain("try 2")
    expect(await call("practice_record", { questionID: idOf(solved), hints: "R2" })).toContain("Recorded (solved, hint R2)")
    expect((await readLog(rt.vault.logPath)).entries).toMatchObject([{ mode: "practice", scheduled: false, correct: true, exercise: EXERCISE, attempt: 2 }])
  })
})
