# Mathesis

Mathesis (Greek μάθησις, "learning") is an [opencode](https://opencode.ai) v2 plugin that teaches you a subject at the
edge of what you already understand, and then keeps it in your memory with spaced repetition.

1. **Probe** finds what you can already reason from and where your reasoning runs out, from your answers, your confidence
   and your thinking. It asks only what would change the lesson, then stops; the rest is checked while teaching.
2. **Plan** writes a dependency map from what you already hold to your goal.
3. **Teach** goes one reasoning step at a time: predict → teach → check. A gap is repaired before anything is built on it.
4. **Spaced review** schedules every idea you demonstrated with [FSRS](https://github.com/open-spaced-repetition/ts-fsrs),
   and asks a newly written question each time.
5. **Practice** gives interleaved problems where you must bring the right idea to mind yourself.
6. **Coding exercises** (Python and Rust) let you prove an idea by writing code in your own editor, checked by tests.

Everything you learn is plain Markdown in a folder (default `~/mathesis`) that you can read and edit in any editor.

> **Disclaimer: this is a heavily AI-assisted port (A lot of slop but it works for me).** Mathesis ports the learning method of
> [LearnHarness](https://github.com/amosblomqvist/learnharness) to opencode and adds spaced repetition. The design and
> the decisions are the maintainer's, but most of the code, prompts, tests and documents were written by an AI model
> reviewed by separate AI review agents and checked by hand in the opencode TUI. It is early
> software: expect rough edges, read `docs/history.md` for what was and was not verified, and please report problems.

## Requirements

- opencode 2.6.6 or a later 2.x release (the v2 plugin API), with the terminal UI.
- Bun, which opencode uses to load plugins.

## Install

Run `opencode plugin add opencode-mathesis`, or add the package to `plugins` in `~/.config/opencode/opencode.jsonc`
yourself, then restart opencode:

```jsonc
{
  "plugins": ["opencode-mathesis"]
}
```

With options. opencode passes options to each part from its own config file: the server part reads them from
`opencode.jsonc`, the TUI part from `~/.config/opencode/cli.json` (the TUI config). The TUI options (`notify`,
`panelKey`) only work in `cli.json`:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugins": [
    {
      "package": "opencode-mathesis",
      "options": {
        "vault": "~/mathesis",
        "reviewCap": 20,
        "exercises": true // false: no coding exercises, no code is run
      }
    }
  ]
}
```

```jsonc
// ~/.config/opencode/cli.json
{
  "plugins": [
    { "package": "opencode-mathesis", "options": { "notify": true, "panelKey": "<leader>p" } }
  ]
}
```

From a checkout: `git clone https://github.com/AlapinEnjoyer/mathesis && cd mathesis && bun install` (this also builds
the TUI part into `dist/`), then put the absolute path of the checkout in `plugins`.

## Use

| Command | What it does |
|---|---|
| `/mathesis-setup` | Run once (the first `/learn`, `/recall` or `/practice` offers it). Writes the `mathesis` agent (`~/.config/opencode/agents/mathesis.md`) and the vault folders. |
| `/mathesis-forget [topic]` | Forgets a topic: its note, its cards, its session notes, its coding exercises and their review history move to `.trash/` in the vault (after you confirm). Move the files back to restore it. In Desktop, the Overview's topic list has the same button. |
| `/learn <goal>` | Starts a new session, `Mathesis: <goal>`, in the probe phase. `/learn` alone lets you continue a topic. |
| `/recall [topic]` | Spaced review of the cards due today, interleaved across topics (at most 20 per session). |
| `/practice [topic]` | Interleaved practice problems built from the cards you hold, weakest first. |
| `/mathesis` | Status: cards due per topic (or the next review date), recent lapses, misconceptions, and your calibration: how often you were right at each confidence you gave. |
| `/mathesis panel`, `/mathesis-panel` | Toggles the side panel (key `ctrl+x p`, which is `<leader>p`; change it with the `panelKey` option, `false` unbinds): what this session did so far, the plan as numbered steps in layers (Start / Then / Later / Goal) with a progress bar and coloured marks, the same plan drawn as boxes, and the cards due today. It opens by itself whenever the plan is set or changed in the session you are viewing. |

You don't need the commands every time: switch to the `mathesis` agent and say what you want to learn.

Questions appear as forms in the chat. You give your answer (or "I don't know"), your confidence, and optionally your
thinking. Every idea you demonstrate in a check becomes a card in your vault. The footer shows how many cards are due,
and once a day you get a notification when cards are due and the terminal is in the background (`notify: false` turns
it off).

### Coding exercises

When you learn a programming language or practise algorithms (LeetCode-style problems), Mathesis can give you a coding
exercise while teaching, in `/recall` and in `/practice`. You can also just ask for one.

1. It writes a folder in your vault, `exercises/<date>-<name>/`, with a starter file, the tests and the task. The form
   shows the path and the command to run the tests.
2. You write the code in your own editor and run the tests yourself as often as you like.
3. In the form, choose **My file is saved: run the tests**, or **I'm stuck** for a hint. Your code, the test output and
   your thinking go to the tutor, who reads the code and not only the result. After a failed try you go on with the same
   file.

Solved on the first try counts like any right answer; solved after a failed try or a hint counts as a harder recall, so
the card comes back sooner. Before you see an exercise, Mathesis checks that the tutor's own solution passes the tests
and that the starter code does not.

You need `python3` or `cargo` installed; Mathesis installs nothing. Exercises use the standard library only. See
[Privacy and permissions](#privacy-and-permissions) for how the code is run.

### Models

A Mathesis session uses the model you have selected when you start it (in the TUI, or in the Desktop session you run the
command in), and never switches it, so the provider's prompt cache stays warm.

### Dictation

Mathesis has no speech feature of its own. Use a system-wide dictation app (for example
[Hex](https://github.com/kitlangton/Hex) on macOS): it types into the focused field, so you can speak your answer and
your thinking straight into the question form.

## Desktop app

Mathesis also runs in the [opencode Desktop app](https://opencode.ai) (2.6.6 or later), with the same commands and the
same vault. Desktop loads the plugin from `opencode.jsonc`; the first time, it asks you to enable it (it needs to call
Mathesis's own server methods, `server-rpc`).

- **Questions** open in a **Question** tab beside the chat: options as full-width rows, a confidence picker, and fields
  for your answer and thinking. **Skip** drops the question. A question in another session shows a notification.
- **Mathesis** tab (`⌘⇧M`): the plan drawn as a map, coloured by what you have learned, what is due and where you are,
  with a progress bar; **List** shows it as numbered steps.
- **Overview** (`/mathesis`): cards due over the next two weeks, answers per day, how much you remembered, your streak,
  your calibration, and every topic (click to review or continue it, or forget it).
- A **due** pill above the composer starts the review.

Desktop and the TUI share one background service. Desktop takes the questions of sessions open in it; the terminal
takes the rest. This uses opencode's experimental GUI plugin API, which can change between releases.

## The vault

```
~/mathesis/
  ideas/<id>.md                        one idea = one card
  topics/<id>.md                       goal, probe assessment, plan, links to the ideas
  exercises/<date>-<name>/             coding exercises: your code, the tests and the task
  sessions/<date>-<topic>-<kind>.md    every question with your answer, confidence and thinking
  log/reviews.jsonl                    every review with your answer, so the schedule can be rebuilt
```

An idea note:

```markdown
---
id: chain-rule-intuition
topic: calculus
kind: proposition
requires: [derivative-as-local-slope]
created: 2026-10-30
srs: {state: review, due: 2026-11-04T09:12:00.000Z, stability: 6.2, difficulty: 5.1, reps: 3, lapses: 0, ...}
due: 2026-11-04
---

Topic: [calculus](../topics/calculus.md)

## Claim
...

## Why
...

Builds on: [derivative as local slope](./derivative-as-local-slope.md)

## Picture
```mermaid
graph LR
  x --> u["u = g(x)"] --> y["y = f(u)"]
```

## Known misconceptions

## Asked before
- earlier question stems, so new reviews use new wording
```

The notes link to each other with plain Markdown links, so Obsidian's graph view (or any Markdown tool) shows the
structure: a card links its topic and the cards it builds on; a topic links its cards and, under **Related topics**,
other topics whose cards it builds on or that build on it; a session note links its topic and the cards it created,
reviewed or recorded as misconceptions. In a topic's plan list, each step that already has a card links to it.

In Obsidian, `srs` (and a topic's `plan`) show as raw text in the Properties panel, because Obsidian can't display
nested values. Don't edit them there. `due` repeats the next review date as a plain date that Obsidian can show, sort
and filter; Mathesis only writes it, and `srs` decides.

When an idea is a structure or a flow, the model draws it: a small Unicode diagram in the chat (the terminal does not
render mermaid), and a mermaid diagram in the card's **Picture** section, which Obsidian renders.

Edit notes freely: Mathesis re-reads them every time, keeps keys and sections it does not know, and never overwrites
the Claim or Why you wrote. Setting a card's `due` to a past date makes it due.

## Privacy and permissions

Mathesis sessions may read files (for example your own notes), but they cannot edit files, run shell commands or
call the opencode API: Mathesis writes the vault through its own tools.

**Coding exercises run code on your machine**: your solution, and tests and a sample solution written by the model. The
sample solution runs before you see the exercise. Each run gets a temporary folder, a time limit (20 s for Python, 60 s
for Rust) and none of opencode's environment variables such as API keys. On macOS it also runs in a sandbox
(`sandbox-exec`) without network and without writing outside that folder; it can still read your files. On other
systems, or when that sandbox is not available, it runs as a normal program with your permissions. This limits
accidents; it is not a security boundary. Set `"exercises": false` to turn it off.

Nothing leaves your machine except the conversation with the model
provider you use in opencode.

## Development

`bun install`, `bun test`, `bun run typecheck`. See `AGENTS.md` for how to test in the TUI, `docs/decisions.md` for the
design decisions, `docs/spike.md` for what the opencode API does in practice, and `docs/history.md` for how Mathesis
was built and what is still open.

Use a separate checkout for daily use: opencode loads the plugin from the folder, and a half-finished change there can
make it fail to load until `opencode service restart`.

## License

AGPL-3.0. Mathesis adapts prompt text and ideas from [LearnHarness](https://github.com/amosblomqvist/learnharness) by
Amos Blomqvist. See `NOTICE.md`.
