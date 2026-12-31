import { spawn } from "node:child_process"
import { access, constants, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"

/** A coding exercise's fixed parts: what the learner starts from and the tests that decide whether it is solved. */
export type ExerciseCode = {
  language: LanguageID
  starter: string
  tests: string
}

export interface Language {
  label: string
  /** The one file the learner edits, relative to the exercise folder. */
  solutionFile: string
  testFile: string
  /** Fixed files next to them. */
  extra: Readonly<Record<string, string>>
  program: string
  /** Runs the tests in a folder that holds the files above. */
  args: readonly string[]
  /** What the learner types to run the tests in the exercise folder. */
  command: string
  timeoutMs: number
}

export const LANGUAGE_IDS = ["python", "rust"] as const
export type LanguageID = (typeof LANGUAGE_IDS)[number]

export const LANGUAGES: Readonly<Record<LanguageID, Language>> = {
  python: {
    label: "Python",
    solutionFile: "solution.py",
    testFile: "test_solution.py",
    extra: {},
    program: "python3",
    args: ["-m", "unittest", "test_solution"],
    command: "python3 -m unittest test_solution",
    timeoutMs: 20_000,
  },
  rust: {
    label: "Rust",
    solutionFile: "src/lib.rs",
    testFile: "tests/exercise.rs",
    extra: {
      // An own (empty) workspace, so a Cargo.toml in a folder above does not claim the exercise.
      "Cargo.toml": '[package]\nname = "solution"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\n',
      ".gitignore": "target/\n",
    },
    program: "cargo",
    args: ["test", "--offline", "--quiet", "--test", "exercise"],
    command: "cargo test",
    timeoutMs: 60_000,
  },
}

/** All files of an exercise with `solution` as the learner's file. */
export function exerciseFiles(code: ExerciseCode, solution = code.starter): Record<string, string> {
  const language = LANGUAGES[code.language]
  return { ...language.extra, [language.solutionFile]: withNewline(solution), [language.testFile]: withNewline(code.tests) }
}

const withNewline = (text: string) => (text.endsWith("\n") ? text : `${text}\n`)

export async function writeFiles(dir: string, files: Readonly<Record<string, string>>) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true })
    await writeFile(join(dir, name), content, "utf8")
  }
}

export interface TestRun {
  /** `error`: the tests could not be run at all; this says nothing about the code. */
  status: "passed" | "failed" | "timeout" | "error"
  output: string
}

export type RunTests = (code: ExerciseCode, solution: string, signal?: AbortSignal) => Promise<TestRun>

/**
 * Runs the exercise's own tests against `solution` in a fresh temporary folder, which is removed afterwards. The
 * tests come from the committed exercise, so edits to the test file in the exercise folder change nothing here.
 */
export const runTests: RunTests = async (code, solution, signal) => {
  const language = LANGUAGES[code.language]
  const program = await findProgram(language.program)
  if (!program) return { status: "error", output: `${language.program} is not installed (or not on the PATH).` }
  const dir = await realpath(await mkdtemp(join(tmpdir(), "mathesis-run-")))
  try {
    // rustup's cargo is a proxy that fails without a usable toolchain; that is not the learner's failure.
    const usable = await execute(program, ["--version"], dir, 10_000, signal)
    if (usable.exitCode !== 0) return { status: "error", output: clean(usable.output, dir) || `${language.program} does not run.` }
    await writeFiles(dir, exerciseFiles(code, solution))
    const run = await execute(program, language.args, dir, language.timeoutMs, signal)
    const output = clean(run.output, dir)
    if (run.timedOut) return { status: "timeout", output: `${output}\n(stopped after ${language.timeoutMs / 1000} s)`.trim() }
    if (run.exitCode === null) return { status: run.launched ? "failed" : "error", output: output || "The test process was killed." }
    return { status: run.exitCode === 0 ? "passed" : "failed", output }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const HEAD = 4000
const TAIL = 2000

/** Compilers put the first error first, test runners the summary last: keep both ends. */
function clean(output: string, dir: string): string {
  const text = output
    .replaceAll(`${dir}/`, "")
    .replaceAll(dir, ".")
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .trim()
  return text.length <= HEAD + TAIL ? text : `${text.slice(0, HEAD)}\n… (shortened) …\n${text.slice(-TAIL)}`
}

/** opencode's background service can have a shorter PATH than the learner's shell. */
const searchPath = () => [...(process.env.PATH ?? "").split(delimiter), join(homedir(), ".cargo", "bin"), "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean)

async function findProgram(name: string): Promise<string | undefined> {
  for (const dir of searchPath()) {
    const path = join(dir, name)
    if (await access(path, constants.X_OK).then(() => true, () => false)) return path
  }
  return undefined
}

/** Only what the tools need: no API keys from opencode's environment. */
function environment(dir: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: searchPath().join(delimiter),
    TMPDIR: dir,
    PYTHONDONTWRITEBYTECODE: "1",
    CARGO_TERM_COLOR: "never",
    // Never download a toolchain because of an exercise.
    RUSTUP_AUTO_INSTALL: "0",
  }
  for (const key of ["HOME", "LANG", "LC_ALL", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "CARGO_HOME", "DEVELOPER_DIR", "SDKROOT"]) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}

const SANDBOX = "/usr/bin/sandbox-exec"

/** No network, no opening of other apps, and writes only inside `dir`. Reading stays allowed. */
export const sandboxProfile = (dir: string) =>
  [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny lsopen)",
    "(deny appleevent-send)",
    "(deny file-write*)",
    `(allow file-write* (subpath ${JSON.stringify(dir)}) (literal "/dev/null") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))`,
  ].join("")

let sandboxWorks: Promise<boolean> | undefined
/** macOS only. It fails inside another sandbox; the tests then run as a normal program, like on other systems. */
export function sandboxed(): Promise<boolean> {
  return (sandboxWorks ??=
    process.platform !== "darwin"
      ? Promise.resolve(false)
      : new Promise((resolve) => {
          const child = spawn(SANDBOX, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" })
          child.on("error", () => resolve(false))
          child.on("exit", (code) => resolve(code === 0))
        }))
}

const KEPT = 256 * 1024

interface Execution {
  launched: boolean
  exitCode: number | null
  timedOut: boolean
  output: string
}

async function execute(program: string, args: readonly string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<Execution> {
  signal?.throwIfAborted()
  const [command, argv] = (await sandboxed()) ? [SANDBOX, ["-p", sandboxProfile(cwd), program, ...args]] : [program, [...args]]
  return new Promise((resolve, reject) => {
    // An own process group, so a stop also reaches what the tests started.
    const child = spawn(command, argv, { cwd, env: environment(cwd), detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let head = ""
    let tail = ""
    let timedOut = false
    let settled = false
    const add = (chunk: string) => {
      const room = KEPT - head.length
      if (room > 0) head += chunk.slice(0, room)
      if (chunk.length > room) tail = (tail + chunk.slice(Math.max(0, room))).slice(-KEPT)
    }
    const kill = () => {
      try {
        process.kill(-child.pid!, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
    }
    const done = (result: Pick<Execution, "launched" | "exitCode">, extra = "") => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (signal?.aborted) reject(signal.reason)
      else resolve({ ...result, timedOut, output: head + tail + extra })
    }
    const onAbort = () => kill()
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    signal?.addEventListener("abort", onAbort, { once: true })
    child.stdout.setEncoding("utf8").on("data", add)
    child.stderr.setEncoding("utf8").on("data", add)
    child.on("error", (error) => done({ launched: false, exitCode: null }, error.message))
    child.on("exit", (code) => {
      // Something the tests left running may hold the pipes open: stop it, and do not wait for it.
      kill()
      setTimeout(() => done({ launched: true, exitCode: code }), 200).unref()
    })
    child.on("close", (code) => done({ launched: true, exitCode: code }))
  })
}
