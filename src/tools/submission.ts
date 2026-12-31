import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { LANGUAGES, runTests, type TestRun } from "../exercises.ts"
import type { Runtime } from "../runtime.ts"
import type { OpenQuestion } from "../state.ts"

const MAX_BYTES = 64 * 1024

/** `counted: false`: nothing was tested, so this is not an attempt; `message` tells the agent what to do. */
export type Submission = { counted: true; code: string; run: TestRun } | { counted: false; message: string }

const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").trim() === b.trim()

/** Reads the learner's file and runs the exercise's tests against it. */
export async function submit(rt: Runtime, question: OpenQuestion, signal?: AbortSignal): Promise<Submission> {
  const exercise = question.exercise!
  const file = LANGUAGES[exercise.language].solutionFile
  const path = join(rt.vault.exercisePath(exercise.id), file)
  const again = "This does not count as an attempt. Tell the learner in one sentence, then open the exercise again with mathesis_exercise_retry."
  let code: string
  try {
    if ((await stat(path)).size > MAX_BYTES) return { counted: false, message: `\`${path}\` is larger than 64 KB, so it was not run. ${again}` }
    code = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return { counted: false, message: `\`${path}\` does not exist any more, so there was nothing to test. ${again} That puts the starter file back.` }
  }
  if (same(code, exercise.starter)) {
    return { counted: false, message: `\`${path}\` still holds the starter code: the learner probably did not save the file, or edited another one. ${again}` }
  }
  let run: TestRun
  try {
    run = await (rt.runTests ?? runTests)(exercise, code, signal)
  } catch (error) {
    if (!signal?.aborted) throw error
    return { counted: false, message: "The test run was interrupted. The exercise is still there: open it again with mathesis_exercise_retry when the learner goes on." }
  }
  if (run.status === "error") {
    return { counted: false, message: `The tests could not be run, which says nothing about the learner's code:\n${fenced(run.output)}\nThis does not count as an attempt. Tell the learner what is missing. Go on without this exercise, or open it again with mathesis_exercise_retry when it is fixed.` }
  }
  return { counted: true, code, run }
}

/** A code block whose fence is longer than any inside it. */
export function fenced(code: string, language = ""): string {
  const longest = Math.max(2, ...[...code.matchAll(/`{3,}/g)].map((match) => match[0].length))
  const fence = "`".repeat(longest + 1)
  return `${fence}${language}\n${code.trimEnd()}\n${fence}`
}

export const TEST_VERDICT: Readonly<Record<TestRun["status"], string>> = {
  passed: "ALL TESTS PASSED",
  failed: "TESTS FAILED (or the code did not compile)",
  timeout: "TIMED OUT (too slow, or it never ends)",
  error: "NOT RUN",
}
