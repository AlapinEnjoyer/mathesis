# Decisions

Decisions made while building Mathesis, with the reason. Newer entries at the bottom. The handoff (`docs/handoff.md`)
and the spike results (`docs/spike.md`) hold the earlier decisions.

## Phase 1 (core)

- **Practice updates the log only, not FSRS** (handoff §11). Practice problems are composition and transfer tasks:
  a miss often means the composition was hard, not that the idea was forgotten. Practice entries are logged with
  `mode: practice, scheduled: false`. Revisit after using it.
- **Each log entry says whether it changed the schedule** (`scheduled: true|false`; pulls always do). The rebuild
  replays only scheduled entries, so a failed check or a prediction about an idea can be logged without creating
  or moving a card.
- **The notes are the truth; the log is the history.** Tools read the `srs` in the note. A due date edited by hand
  takes effect immediately, and the rebuild agrees again after the next review. The rebuild is for recovery.
- **FSRS weights, retention 0.9 and maximum interval 36500 days are pinned** in `src/srs/fsrs.ts`, so a ts-fsrs
  upgrade cannot change how the log replays.
- **No fuzz, no short-term steps in FSRS.** Without fuzz, rebuilding from `log/reviews.jsonl` gives exactly the state
  in the notes. Without short-term steps the first passed check schedules the card in days, not in 10 minutes; the
  learner meets the idea again in the same session anyway.
- **A lapse pulls each direct foundation forward to "due now"** (never later than it already was). Its memory state
  (stability, difficulty) does not change, because it was not reviewed. This is logged as a `mode: pull` entry so
  that the rebuild reproduces it. Only direct `requires` are pulled, to avoid a cascade through the whole graph.
- **Dates in `srs` are full ISO timestamps.** A date written by hand (`due: 2026-11-04`) is accepted and read as
  midnight UTC. Hand-written review state without a positive stability starts over as a new card instead of
  producing NaN.
- **Updating an existing idea never removes what the learner wrote.** `requires` and `about` are merged; Claim and
  Why are only filled when empty (the tools pass `replace: true` to overwrite); "Known misconceptions" grows.
  The "Builds on:" line is rewritten only while it still has the exact form Mathesis writes; once the learner changes
  it, it is theirs. It links only ideas that have a note, so every link resolves; `requires` keeps all ids.
- **Note formats:** a byte-order mark and CRLF line endings are kept. `## ` headings inside fenced code are not
  sections. Level-1/2 headings in text the tools write are demoted to `###`, so they cannot split a note. When a
  heading occurs twice, the first one is used.
- **Locks are per process.** Two opencode processes writing the same note at the same moment can lose one update.
  This is rare (one learner) and accepted for now.
- **Dates for people are local** (`created`, session note names); FSRS timestamps are UTC ISO strings.
- **A relative `vault` option is resolved against the home directory**, so the vault does not move with the
  project opencode runs in.
- **Frontmatter is edited through a yaml Document**, so comments, key order and unknown keys survive. The `yaml`
  library writes flow collections in one compact style (`{a: 1, b: [x]}`), so spacing inside `{ }` written by hand can
  change when Mathesis updates the note. Values do not change.
- **Each note write is atomic** (temporary file + rename) and serialized per file inside the process, so parallel tool
  calls cannot lose updates.
- **Ids are slugs** (`^[a-z0-9]+(-[a-z0-9]+)*$`). Anything else is rejected before a path is built, so a model cannot
  write outside the vault.
- **Leading HTML comments in prompt fragments are stripped** before they go to the model. They hold the attribution
  header for adapted LearnHarness text, which stays in the source files.
- **Phase transitions:** probe → teach, and teach → probe (re-probe a topic). Review and practice sessions keep their
  phase. A session without a phase can enter any phase.

## Phase 2 (probe and teach)

- **Question path, as built and tested in the TUI (2026-10-30):** the tool commits the answer key, the broker emits
  `questionAsked`, the first TUI to `claim` creates the native form with the fixed id `frm_mathesis_<questionID>`,
  and the server watches `form.replied` / `form.cancelled` itself; a TUI also relays them (the first outcome wins).
  A restarted TUI calls `pending` and `form.get` to show or settle open questions. No claim within `claimTimeoutMs`
  (default 4 s) → `fallback: true`, then `mathesis_answer_record`.
- **The answer key is a nested `answerKey` object.** The TUI's tool-call line shows only scalar inputs (`question`,
  `type`, `nodeId`), so the committed answer stays hidden while the form is open (checked in the TUI).
- **Only a passed check creates a card**, and only through the answer record that the question tool stored in the
  session: `idea_upsert` needs the `questionID` of a `check` that was answered correctly (multiple choice) or graded
  correct/partial by the agent (free recall). One answer can be used once.
- **Free-recall grading stays with the conversation model** (handoff §2c): the tool returns the learner's words next
  to the committed answer, and the agent passes its verdict to the tool that records the outcome.
- **`/learn`, `/mathesis-setup` are TUI commands** that call RPC `start` / `setup`; the server creates the session
  with the model (validated against the model list), the `mathesis` agent when it exists, and per-session permissions
  (edit only the vault, no shell).
- **`topic_start` never creates a second topic in a session that has one**, unless `topic` is passed explicitly
  (found in the TUI test: the agent restated the goal in other words).
- **`/mathesis-setup` rewrites the agent file only while it still has the `<!-- mathesis-agent v… -->` marker.**
  Remove the marker to keep your own edits.
- **Misconception cards** have `kind: misconception`, `about: [ids]`, the right model as Claim and the wrong model
  under "Known misconceptions"; the ideas they corrupt link to them. Recording one again rates it Again.

### Phase 2 review fixes

- **A question cannot lock a session.** If the broker no longer knows the open question (server restart), the next
  tool call turns it into a fallback question instead of refusing. Unloading the plugin aborts open questions.
- **Claim, then show, in time.** After a claim the TUI must report `shown` within 15 s; a TUI that dies or cannot
  create the form makes the question fall back instead of hanging. A failed form creation hands the question back.
- **State changes that check something are atomic** (`mutateSession` under the session lock): one open question per
  session, one use per answer (released again if the card write fails), one misconception card per answer and id.
- **`idea_upsert` can only prove the check's own node or a new idea**; it refuses misconception cards and cards of
  another topic. `misconception_record` with a `questionID` needs a real answer that was not right.
- **`answer_record` needs a reply from the learner** after the fallback: a chat message (session `prompt` hook) or an
  answer to the built-in `question` tool (tool `execute.after` hook). Fallback answers are marked in the session note.
- **Mathesis tools are hidden in sessions that are not Mathesis sessions** (another agent and no Mathesis state).
  This depends only on the session, so the tool list stays constant within it.
- **Mathesis sessions and the agent deny all file edits and shell commands.** The Mathesis tools write the vault
  themselves; reading the learner's files stays allowed.
- **TUI calls go to the location of the event**, and the TUI subscribes again after `server.connected`.
- **Not verified yet:** whether the TUI sends its own selected model with the learner's next message in a session
  that Mathesis created with another model (that would switch the model mid-session).

## Phase 3 (spaced review)

- **Review is bound to the served card.** `review_next` sets the session's current card; review questions and
  `review_grade` must be about it, so the model cannot grade another card, an undue card, or one card twice.
- **Grading is atomic per card** (`Vault.updateSrs` under the note's lock). The answer is released only if nothing
  was written; once the card is rescheduled the review counts even if a later write fails.
- **"Due" for people means due today** (before the end of the learner's local day): `/recall`, the footer, the panel
  and `review_next` use it, so a card due at 20:00 comes up in the morning. FSRS and the rebuild use exact times.
- **A lapse** is an Again on a card that had been reviewed before. It is logged with `lapse: true` (status counts only
  these). Its direct foundations become due now, unless they were reviewed today; for a misconception card the ideas
  it corrupts (`about`) are pulled instead of `requires`.
- **A dismissed review question skips the card for the session** without changing its schedule; its wording counts as
  asked before.
- **A misconception recorded without a session topic** takes the topic of the idea it corrupts.

## Phase 4 (practice)

- **A practice problem is a series of attempts**, each a form. "I don't know" or a wrong attempt is a request for a
  hint, not a logged miss; the agent records the concluded problem once with `practice_record` (last attempt, highest
  hint rung `none`/`R0`–`R5`, miss type). The log keeps `hints` and `miss`; ratings use the §5.3 table but are not
  scheduled.
- **Targets rank by current weakness** (time since the last review over stability), misconceptions first while not
  stable, most-served foundations on ties, and cards practised in the last day at the back, so each session differs.
  `practice_targets` shows the full card content, this session's outcomes per target and what to retest.
- **The practice cap is `reviewCap`** (default 20 problems). After a problem the agent continues in the same turn; the
  learner pauses by dismissing a form.
- **The practice phase uses the four modes as question types** (`recall`, `discrimination`, `reverse`,
  `composition`); misconception targets use `discrimination`.

## After the first real use

- **`type` is accepted at the top level or inside `answerKey`.** Models put it inside `answerKey`; the schema no
  longer requires it at the top level (the host rejected those calls before Mathesis saw them), and the tool refuses a
  call without either.
- **The fallback text does not guess a cause.** It says the form could not be shown and tells the agent not to give
  the learner a reason.
- **Ids are cut at a word end**, and **topic ids from a goal keep only the content words** (`topicSlug`). Ids are
  computed once, at creation, so existing notes are not affected.

## Question deadlines (to-do 1)

- **A shown form has no deadline.** `shown` clears the timer instead of re-arming it for ~24.8 days.
- **A plugin reload says so.** `abortAll` (plugin unload) ends questions with cause `unload`; the tool tells the agent
  the form still works and to ask again. In the reload spike (`docs/spike.md`) the generic "interrupted" text made the
  agent give up on forms after three reloads.
- **A fallback is announced.** The tool sets its progress to "the form could not be shown; asking in the chat", and the
  agent tells the learner in one sentence before asking another way.
- **No TUI presence (hello / heartbeat) and no `ready` event.** The missed claim after a reload did not reproduce in
  five attempts; the claim always arrived within 2 ms. The 4 s claim deadline stays. Revisit if a missed claim happens
  again, with the spike's debug logging.

## Voice (to-dos 2 and 3)

- **Mathesis has its own small voice path; it does not use opencode's.** opencode 2.2.1's voice API
  (`experimental.voice`) brokers realtime speech-to-speech sessions with OpenAI, xAI or Google and needs a stored API
  key. Clients with a microphone (Desktop, web) stream audio to it; the TUI and plugins can't use it, and it has no
  local models, no plain transcription and no TTS.
- **It runs in the TUI process**, where the microphone and speakers are. Audio never reaches the opencode server.
  Engines are a local command (whisper.cpp, `say`, piper) or any OpenAI-compatible endpoint (local or cloud, with the
  key read from a named environment variable). Everything is off until `voice.stt` or `voice.tts` is set.
- **Dictated text is attached on the side** (the learner's choice). The native form can't be changed after it's
  created, so the TUI sends the transcript to the server (`dictation`), and the broker adds it to the typed thinking
  as `Spoken: …` when the form is answered, including "I don't know". Text for a closed question is refused.
- **Read-aloud covers the open question only** (title and choices, not "I don't know"). Teaching steps can follow.
- **Keys:** `<leader>v` dictate and `<leader>o` read aloud, both free in opencode 2.2.1. They're bound only when the
  feature is configured, sit in their own high-priority layer, and work while a form is focused.
- **TUI options come from `cli.json`**, not `opencode.jsonc` (found while testing: `voice` was empty in the TUI). This
  also applies to `notify` and `panelKey`; the README now says so.

## UX after the first week

- **Dictation has a status line** above the form (`session.composer.top`): recording, transcribing, or how many
  dictations are attached. The recording toast is short now; `ctrl+x z` (`mathesis.dictate-undo`) drops the last
  dictation (RPC `dictation` with `undo`).
- **Dictation, second pass:** the status line shows a recording timer (`● Recording 0:14`) instead of the recording
  toast, and after transcription the start of the last transcript (the toast disappears after 8 s). The TUI adds the
  dictate key to the thinking field's description when it creates the form (`withDictationHint`), only when `stt` is
  set. A server that doesn't answer or a missing program gives an error naming the address or the program. Prefilling
  the field by closing and reopening the form was considered and dropped: anything typed before would be lost.
- **The first session offers setup** when the mathesis agent is missing (once per TUI start; "Not now" keeps the old
  notice). The check rides on the cheap `due` call, which also returns the next due date for `/recall` when nothing is
  due.
- **Calibration in `/mathesis`**: right answers per stated confidence, from the review log (checks, reviews,
  practice; partial counts as half; "I don't know" left out). A verdict needs at least 3 answers; ±15 points counts as
  well calibrated. Probe answers are not in the log and not counted.
- **The panel shows progress**: steps of the plan that have a card, and what this session did (from log entries with
  the session id).
## Note links

- **Every link is a plain relative Markdown link**, so Obsidian and other tools show the graph without a plugin.
- **A card links its topic** with a `Topic:` line before its first section, added to older cards on their next write.
  A `Topic:` line the learner wrote is left alone.
- **Topics are related when a card of one builds on a card of the other.** Both topic notes list the other under
  **Related topics** (add-only, like **Ideas**).
- **A session note links its topic and every card it created or touched** (`Card created`, `Card reviewed again`,
  misconception cards). Review questions already linked their card.
- **Plan steps link to their cards** in the topic note's "Foundations first" list, once the card exists. The Plan
  section is rewritten when a plan step gets its card (it was already machine-written by `plan_set`). Steps without a
  card stay plain text: a link to a missing note would let a click in Obsidian create an empty card file. The mermaid
  map stays unlinked for the same reason (Obsidian's `internal-link` class links by label, and labels are titles).
- **A flat `due` date** (local calendar day) is written next to `srs` on every schedule change, because Obsidian's
  Properties panel can't show nested maps. It is display only; `srs.due` decides.
- **Topic ids drop file extensions** (`.md`, `.txt`, `.pdf`, …) when made from a goal that names a file.

## Diagrams

- **In the chat: Unicode box diagrams** in a code block, at most about 15 lines and 70 columns, only for structures and
  flows. The terminal renders neither mermaid nor LaTeX; box characters in a monospace block do render.
- **In the notes: a mermaid Picture section** on cards, from an optional `diagram` on `idea_upsert` (checked to start
  like a mermaid diagram; the fence is optional). Filled once, like Claim and Why, so a learner's edit stays. Reviews
  show the picture to the model with a note to redraw it in Unicode.
- **Excalidraw not built.** An Excalidraw MCP server added to opencode would already be callable by the Mathesis agent
  (it denies only file edits and shell); files in the vault were judged too fragile.

## npm package (0.6.1)

- **The TUI part ships compiled** (`dist/tui.js`, built by `scripts/build-tui.ts` with OpenTUI's Bun plugin). opencode
  compiles a local plugin's `.tsx` with its Solid transform and provides OpenTUI and Solid to it, but loads a package's
  files as they are: 0.6.0 shipped `src/tui.tsx`, which compiled for React ("Cannot find package 'react'"), and with a
  `@jsxImportSource` pragma still failed on `@opentui/solid`. Compiled JavaScript gets OpenTUI and Solid from the
  host, like other v2 TUI plugins (`opencode-cost-details`).
- **OpenTUI and Solid stay optional peers.** Required peers made npm install its own, newer copies, and the panel
  stopped updating (two Solid runtimes); pinned exact versions made the install fail against newer `@opencode/plugin`.
- **The server part ships as TypeScript** (`src/server.ts`); it loaded from npm in 0.6.0.
- `prepare` and `prepack` build `dist/`, so `bun install` in a checkout and `npm pack`/`npm publish` always include it.

## Plan display (0.6.3)

- **The learner could not read the plan they were asked to confirm.** `mathesis_plan_set` shows in the chat only as its
  raw input (mermaid squashed into one line); the readable plan was in a side panel that was closed by default, and the
  prompt said never to draw the plan in prose.
- **One layout everywhere**: numbered steps in layers, `planLayers` / `renderPlanText` in `src/plan.ts`. Prerequisites
  are step numbers (`needs 2, 3`), not repeated titles, so rows stay short. Headings are Start / Then / Later / Goal,
  shown where the heading changes. The topic note keeps its nested list with card links (Obsidian), and `topic_status`
  keeps the indented tree.
- **The model pastes the plan once per plan version**, in a code block, from the tool result; after a rewrite only what
  moved. The tool result says so, and the planning prompt (teach phase) does too.
- **The pasted plan is a box diagram that the code draws** (`renderPlanDiagram`), not one the model sketches: one
  numbered box per step in foundations-first order, an arrow to the box below only when that step needs the one above,
  other prerequisites named in the box (`needs 1, 3`). A model-drawn diagram looks the same but could show dependencies
  the plan does not have; this one can't. The panel keeps the numbered, coloured list (a narrow column).
- **The panel opens by itself the first time a session gets a plan** (`planUpdated`, once per session and TUI run, only
  when that session is on screen). Closing it keeps it closed; the panel key reopens it.
- **Panel rows are structured** (`step: { n, mark, needs }`): number and mark in a fixed column, so long titles wrap
  under the title; marks use the theme's success / warning / primary colours; a progress bar sits in the heading.
- **Not done:** a side-by-side graph for branching plans (needs a layout algorithm) and rendered mermaid (a terminal
  can't; images through the kitty protocol aren't exposed to plugins). The dictation hint now says that the key starts
  and stops the recording.

## Plan display, second pass (0.6.4)

- **The panel shows the map, not the model.** The model skipped pasting the diagram in a real session, so the box
  diagram is a "Map" section at the bottom of the panel (code-drawn, same step numbers) and the prompt no longer asks
  for a paste. The model refers to steps by number and says what moved.
- **The panel opens on every plan change** in the viewed session (it only opened once before; a learner who closed it
  and then got a rewrite never saw it). Closing it by hand still works with the key.
- **`ctrl+x p` is the default panel key** (`ctrl+x m` is opencode's model picker); `panelKey: false` leaves it unbound.
  It is bound as `<leader>p` (0.6.5): opencode does not read a literal `ctrl+x p` as the leader chord (the palette
  listed the key but pressing it did nothing, found in tmux), so a `panelKey` starting with `ctrl+x ` is rewritten to
  `<leader>`. The dictation keys were already `<leader>v/z/o`.
- **Titles use a short goal (0.6.6).** The session title and the panel title were the whole `/learn` text. A long goal
  filled opencode's sidebar and pushed Context, the token count and the path off the screen, which looked like the
  sidebar was gone (reproduced in tmux on 0.6.5). `shortGoal` keeps the first line, cut to 60 characters. The full goal
  stays in the topic note. A session that already exists keeps its old title.
- **Legend and map spacing (0.6.7).** The legend names only the marks the plan shows, is left out while every step is
  still to learn, and is separated by spaces (`·` is also the "to learn" mark, which gave `now · · to learn`). Boxes
  that are not joined by an arrow now touch, with no blank line, so the map takes less height.

## Desktop GUI (0.7.0)

- **A third part, not a port.** `src/gui.tsx` builds to `dist/gui-experimental.cjs`. The server part and the TUI code stay
  as they were; the GUI talks to the same RPC contract. No Electron main process: Node work is in the server part, and
  plugin GUIs do not load in the `opencode serve` browser UI anyway (checked on 2.2.1, the app loads them through a
  desktop bridge).
- **Questions are a side-panel tab, not a dialog.** A dialog hid the chat, overflowed the window with the confidence
  options, cancelled on close, and blocks host keybinds. The tab keeps drafts and has an explicit Skip. No native form is
  created: `claim`, `shown` and `relay` work unchanged.
- **The Question tab stays after a submit (0.7.1).** Between questions it shows a short note and the next question
  reuses it, so the learner is not moved to the plan, and the side area does not close. The learner can close it then.
- **No `createResource` in the GUI (0.7.1).** Reading a resource while it loads suspends the host's session view, which
  takes the chat out of the page and back, so every `sessionChanged`, `cardsChanged` and due refresh rebuilt it and a
  long chat could lose its place. `loaded` in `src/gui.tsx` does the same with a plain signal.
- **Tabs open with `{ tab: "select" }`.** The default reuses the preview slot, so the plan and the question replaced
  each other.
- **Only claim sessions open here.** Desktop and the TUI share one background service and the first claim wins, so a
  Desktop that claimed everything would take questions away from the terminal.
- **The plan is drawn by us** (`src/plan-layout.ts`), not mermaid: state colours, one view instead of a list plus graph.
  A line that skips a row goes through a gap, not behind a card. Colours are the app's `--v2-*` theme tokens.
- **LaTeX is opt-in through the first message** (`start` with `math: true`). The system prompt stays the same for every
  client, so the prompt cache holds, and the terminal keeps its Unicode rule.
- **Dictation sends a WAV through the `transcribe` RPC**, 16 kHz from Web Audio: no browser codec, no CORS with
  whisper-server. It reads `voice.stt` from the server options.
- **Keys:** Desktop has no leader, so `mod+alt+v`, `mod+alt+z`, `mod+shift+m` (`mod+shift+v` is paste as plain text).

## Refactor 0.8: voice out, old Desktop part out

- **No voice feature.** Dictation (`voice.ts`, `wav.ts`, the broker's spoken text, RPC `dictation` and `transcribe`,
  the TUI status line and keys) and read-aloud are removed. A system-wide dictation app (Hex) types into the focused
  field, which works in the native TUI form, where Mathesis's own dictation could only attach text on the side.
- **The 0.7 Desktop part is removed.** opencode 2.6 replaced the GUI plugin API: `@opencode/plugin/gui` is gone, and
  Desktop loads Psychoscript plugins (`plugin.toml`, `defineWindow`, `@opencode/ui` nodes). In 2.6.3, Desktop does not
  yet load a GUI part from an npm package ("pending runtime support"), so the new Desktop part starts as a local
  plugin folder.
- **Target opencode 2.6.3** (`mise.toml`, devDependencies, engines). The server and TUI parts typechecked unchanged
  against it; OpenTUI peers move to `>=0.8.0` as `@opencode/plugin` 2.6.3 asks.
- **Both clients stay.** The TUI keeps the full learning loop; features the terminal can't show well (drawn plan map,
  dashboard, rich question panel) may be Desktop-only.
- **The Desktop part (`gui/`) is a Psychoscript plugin**, plain JavaScript with JSDoc types checked against
  `@opencode/plugin/gui-experimental` (`bun run typecheck`). It is found through the `./gui-experimental` export, which
  points at `gui/plugin.toml`, and asks for one capability, `server-rpc`. It uses the same RPC contract as the TUI;
  RPC events arrive as server events named `rpc.mathesis.<event>`, and RPC results come wrapped in `output`.
- **No LaTeX in Desktop for now.** The host's markdown in a plugin panel shows `$…$` as is (seen in the question tab),
  and the `math` hint showed in the chat as part of the learner's first message. Desktop sessions use the Unicode rule
  like the TUI.
- **Panel step rows carry their layer** (`step.layer`), so a client that draws the plan groups steps without parsing
  the text rows.
- **No model choice.** A session uses the model of the client that starts it: the TUI's selected model, or the model
  of the Desktop session the command ran in (from the home screen, the server's default). The `models` option, the
  stored choice and setup's model questions are gone; setup only writes the agent file and the vault folders.
- **Forgetting a topic moves it to the trash, never deletes.** `Vault.forgetTopic` moves the topic note, the cards whose
  `topic` is it, its session notes and their log lines to `.trash/<time>-<topic>/` in the vault layout, so moving the
  files back restores it. Cards of other topics that build on a forgotten card keep their `requires` (their links stop
  resolving). The log is rewritten under the vault's lock, but `appendLog` does not take that lock: a review logged in
  the same moment as a forget could be lost. Rare (the learner starts both), and accepted.
- **A question can show in two windows.** The TUI claims every question; Desktop claims only those of sessions open in
  it. When the TUI won the claim for a session that is also open in Desktop, Desktop shows the question in its tab too
  (from `pending`). The first answer counts; the TUI then cancels its native form if it is still open ("Answered in
  another window."), after checking its state, so a form answered in the TUI is never marked cancelled.

## 0.8.1: quiz key, shorter probe, past attempts

From the LearnHarness changes up to 2026-12-23 and the first real `/learn` session (17 questions).

- **Quiz options are shuffled by the tool.** The model put the correct option at B in 15 of 17 questions. The order is
  random per question and stored with it, so the form, the verdict and the session note agree. The result lists the
  options as shown, because the learner's thinking may name letters.
- **The key repeats the option's text (`correctOption`), not its number.** In that session one key pointed at an option
  the explanation called wrong. LearnHarness keys by text too. A key that matches no option is refused, with the list.
- **The probe stops when the lesson can be planned.** The old rule ("a strand that never breaks is not done") led to
  15 probe questions, one of them a repeat right after "I don't know". Now a question must be able to change the
  lesson; `probe_done` takes `untested` per strand, and the teaching checks that before it builds on it. Each probe
  result says how many were asked. There is no hard limit: subjects differ.
- **Past attempts come from the log, not the session notes.** An all-topics `/recall` has no session note. Log entries
  now keep the learner's answer and thinking (at most 600 characters each); older lines show without them.
- **The FSRS rating table is unchanged.** The confidence prompt now says a confident right pick without reasoning is
  weak evidence, but such a check is still rated Easy at 90% unless the agent passes `cleanReasoning: false`.

## Coding exercises (0.9.0)

For programming languages and LeetCode-style practice. LearnHarness has them as a plugin with an editor in its own app.

- **The learner works in their own editor**, on a file in the vault (`exercises/<id>/`). A terminal form is no place to
  write code, and the editor brings highlighting and rust-analyzer (Rust exercises are Cargo projects for that reason).
- **`mathesis_exercise` is a third question kind (`code`)**, not a separate flow: same broker, form, answer record, one
  use per answer. The form's answer is "run the tests" or "I'm stuck". Desktop needed no change.
- **The agent still has no shell.** It writes a starter, tests and a solution; Mathesis fixes the program and its
  arguments per language. LearnHarness lets the model choose the program, which is a shell in all but name. The tests
  are still code the model wrote, so this is a smaller surface, not a safe one.
- **An exercise is checked before it is posed**: the model's solution must pass and the starter must fail. A refusal goes
  back to the model; the learner never meets an unsolvable exercise or a test that tests nothing.
- **Runs are isolated as far as that is cheap**: a fresh temporary folder, the committed tests (edits to the test file
  in the vault change nothing), a time limit, a short environment, and `sandbox-exec` on macOS (no network, writes only
  in the folder). `sandbox-exec` is deprecated but works on macOS 27. There is no sandbox on Linux yet.
- **`RUSTUP_AUTO_INSTALL=0`**, and `cargo --version` is checked first: otherwise rustup downloads a whole toolchain when
  the default one is missing (it happened while this was built), or its error would look like the learner's failure.
- **Tests are evidence, the agent reads the code.** A verdict can lower a passing result, never raise a failing one.
  Solved after a failed try or a hint is `partial` (rated Hard) in teaching and review. Practice keeps its hint rungs.
- **What is not an attempt**: an unchanged starter (usually an unsaved file), a missing file, tests that cannot run.
- **`mathesis_exercise_retry` reopens the exercise with the learner's file.** The solution enters the session note only
  once theirs passes, because the note is open to them while they work.
- **A step change no longer opens the plan panel, and the panel leaves the keyboard with the chat.** Found in the live
  test: the host focuses a panel it opens, so the question form that came next got no keys until it was clicked. The
  panel now opens only when the plan itself changes, then runs the host's `pane.focus.left`.
- **Python and Rust first.** A language is one entry in `LANGUAGES` (`src/exercises.ts`).
- **opencode 2.7.0: `opencode_api` is denied next to `shell` and `edit`.** A script in Code Mode can now call the
  opencode API, and `shell: deny` does not cover it (tested: status 200 with the old rules, "Permission denied" with the
  new one). A session started that way would not have the Mathesis rules. Sessions get the rule when Mathesis starts
  them; the agent file gets it from the next `/mathesis-setup`. Older 2.6 releases have no such action to match.
- **Target opencode 2.7.0** (`mise.toml`, devDependencies). The minimum stays 2.6.6.
