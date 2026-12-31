import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

export interface Config {
  vault: string
  notify: boolean
  reviewCap: number
  /** Coding exercises run code on the learner's machine; `false` turns them off. */
  exercises: boolean
}

export const DEFAULT_VAULT = "~/mathesis"
export const DEFAULT_REVIEW_CAP = 20

export function expandHome(path: string, home = homedir()): string {
  if (path === "~") return home
  if (path.startsWith("~/")) return join(home, path.slice(2))
  return path
}

/**
 * Plugin options from opencode.jsonc. Unknown or malformed values fall back to defaults. A relative vault path is
 * resolved against the home directory, so the vault does not move with the project opencode runs in.
 */
export function resolveConfig(options: Readonly<Record<string, unknown>>, base = homedir()): Config {
  // MATHESIS_VAULT overrides the option, for development and tests.
  const fromEnv = process.env.MATHESIS_VAULT?.trim()
  const vaultOption = fromEnv || (typeof options.vault === "string" && options.vault.trim() ? options.vault.trim() : DEFAULT_VAULT)
  const expanded = expandHome(vaultOption)
  const vault = isAbsolute(expanded) ? expanded : resolve(base, expanded)

  const cap = Number(options.reviewCap)
  return {
    vault,
    notify: options.notify !== false,
    reviewCap: Number.isInteger(cap) && cap > 0 ? cap : DEFAULT_REVIEW_CAP,
    exercises: options.exercises !== false,
  }
}
