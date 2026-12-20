// The Mathesis Desktop part (opencode Desktop GUI plugin, contract 1.22). It talks to the server part through the
// same RPC contract as the TUI (src/rpc.ts) and draws with the host's own controls, so it follows the app's theme.
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const RPC = "mathesis"
const DUE_REFRESH_SECONDS = 10 * 60
/** A session started here may ask before its tab exists. */
const CLAIM_GRACE_SECONDS = 1.5
const DONT_KNOW = "idk"

/** How each plan state looks. */
const MARKS = {
  held: { label: "Learned", badge: /** @type {const} */ ("success") },
  due: { label: "Due for review", badge: /** @type {const} */ ("warning") },
  current: { label: "Learning now", badge: /** @type {const} */ ("accent") },
  none: { label: "To learn", badge: /** @type {const} */ ("neutral") },
}

/**
 * @typedef {{ value: string; label: string }} Option
 * @typedef {{ key: string; op: "eq" | "neq"; value: string | number | boolean }} Rule
 * @typedef {{ key: string; type: "string"; title?: string; description?: string; required?: boolean; placeholder?: string; options?: Option[]; when?: Rule[] }} Field
 * @typedef {{ id: string; title: string; fields: Field[]; metadata?: Record<string, unknown> }} Form
 * @typedef {{ form: Form; directory?: string }} OpenQuestion
 * @typedef {{ n: number; mark: keyof typeof MARKS; needs: string; layer?: string }} Step
 * @typedef {{ depth: number; text: string; tone?: string; plan?: boolean; step?: Step }} Row
 * @typedef {{ width: number; height: number; nodeWidth: number; nodeHeight: number; nodes: { n: number; x: number; y: number }[]; edges: { from: number; to: number; path: string }[] }} PlanMap
 * @typedef {{ title: string; rows: Row[]; progress?: { learned: number; total: number }; map?: PlanMap }} View
 * @typedef {{ cards: number; due: number; reviews: number; retention?: number; streak: number; forecast: { day: string; due: number }[]; activity: { day: string; answers: number; right: number }[]; calibration: { confidence: number; answers: number; rate: number }[]; topics: { id: string; goal: string; cards: number; due: number; planned?: number; learned?: number }[] }} Overview
 */

/** Steps side by side in the map for a pane this wide; a card may shrink to 80 % before a row gets fewer steps. */
const perRowFor = (/** @type {number} */ width) => Math.max(1, Math.min(3, Math.floor((width - 32 + 24) / (190 * 0.8 + 24))))
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
/** "2026-12-20" → "Sun 20" */
const dayLabel = (/** @type {string} */ day) => `${WEEKDAYS[new Date(`${day}T12:00:00`).getDay()]} ${Number(day.slice(8))}`

/**
 * The readable message in an RPC failure, wherever the host put it.
 * @returns {string | undefined}
 */
function failure(/** @type {any} */ value) {
  if (typeof value === "string") return value
  if (!value || typeof value !== "object") return undefined
  for (const key of ["reason", "message", "error", "data"]) {
    const found = failure(value[key])
    if (found) return found
  }
  return undefined
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  const Layout = ctx.GetService("Layout")
  const Tabs = ctx.GetService("Tabs")
  const Notifications = ctx.GetService("Notifications")

  /** Fired on every change the surfaces show; it redraws only this plugin's surfaces. */
  const changed = ctx.CreateSignal()
  const redraw = () => changed.Fire()

  /** @type {number | null} */
  let due = null
  /** @type {Map<string, View>} Panel views by session, dropped on every server change. */
  const views = new Map()
  const loading = new Set()
  /** @type {Map<string, OpenQuestion>} The open question of each session shown here. */
  const questions = new Map()
  /** Sessions started from this window: they are ours before their tab exists. */
  const startedHere = new Set()
  /** @type {Map<string, { Dismiss(): void }>} "A question is waiting" toasts, by form id. */
  const waiting = new Map()
  let setupOffered = false
  /** How the plan is shown: the drawn map or the list. */
  let planMode = "map"

  // The editors belong to setup (the host keeps the n-th editor across hot reloads), so one pair serves every question.
  const answerEditor = ctx.CreateEditor()
  const thinkingEditor = ctx.CreateEditor()
  /** The choice fields of the question on screen, and which form they belong to. */
  let choices = /** @type {Record<string, string>} */ ({})
  let shownForm = ""

  ctx.BindHotState(
    () => ({ questions: [...questions], startedHere: [...startedHere], choices, shownForm }),
    (saved) => {
      if (!saved) return
      for (const [id, question] of saved.questions ?? []) questions.set(id, question)
      for (const id of saved.startedHere ?? []) startedHere.add(id)
      choices = saved.choices ?? {}
      shownForm = saved.shownForm ?? ""
    },
  )

  /**
   * Calls the server part. The server part runs once per folder, each with its own questions, so a call about a
   * question goes to the folder its event came from; other calls go to the folder of the session on screen.
   * @param {string} method
   * @param {Record<string, unknown>} [input]
   * @param {string} [directory]
   * @returns {Promise<any>}
   */
  async function call(method, input = {}, directory) {
    const folder = directory ?? Sessions.Routed()?.directory
    const response = await Server.RpcAsync(RPC, method, input, folder ? { directory: folder } : undefined)
    if (!response.ok) throw new Error(failure(response.json) ?? response.error ?? (response.text || `RPC ${method} failed (${response.status})`))
    const json = /** @type {any} */ (response.json)
    return json && typeof json === "object" && "output" in json ? json.output : json
  }

  const failed = (/** @type {unknown} */ error) =>
    void Toast.Show({ title: "Mathesis", description: error instanceof Error ? error.message : String(error), variant: "error" })

  /** Everything the panels show may have changed. */
  function invalidate() {
    views.clear()
    overviewData = undefined
    void refreshDue()
    redraw()
  }

  async function refreshDue() {
    try {
      due = (await call("due")).due ?? 0
    } catch {
      due = null
    }
    redraw()
  }

  /** @param {string} sessionId @param {number} perRow */
  async function loadView(sessionId, perRow) {
    const key = `${sessionId}:${perRow}`
    if (loading.has(key)) return
    loading.add(key)
    try {
      views.set(key, await call("panel", { sessionID: sessionId, perRow }, Sessions.Get(sessionId)?.directory))
    } catch (error) {
      views.set(key, { title: "Mathesis", rows: [{ depth: 0, text: `Could not load: ${failure(error) ?? String(error)}` }] })
    } finally {
      loading.delete(key)
      redraw()
    }
  }

  /** @type {Overview | undefined} */
  let overviewData
  let overviewLoading = false
  async function loadOverview() {
    if (overviewLoading) return
    overviewLoading = true
    try {
      overviewData = await call("overview")
    } catch (error) {
      failed(error)
    } finally {
      overviewLoading = false
      redraw()
    }
  }

  // Sessions ---------------------------------------------------------------------------------------------------

  async function offerSetup() {
    if (setupOffered) return
    const { setupNeeded } = await call("due").catch(() => ({}))
    if (!setupNeeded) return
    setupOffered = true
    const run = await Dialog.ConfirmAsync({
      title: "Mathesis is not set up yet",
      body: "Setup writes the mathesis agent (its permission rules) and the vault folders. Without it, sessions use the default agent.",
      confirmLabel: "Set up now",
      cancelLabel: "Not now",
    })
    if (run) await setup()
  }

  async function setup() {
    try {
      const result = await call("setup")
      Toast.Show({ title: "Mathesis is set up", description: `Notes go to ${result.vault}. Start with /learn.`, variant: "success" })
    } catch (error) {
      failed(error)
    }
  }

  /** @param {{ kind: "learn" | "recall" | "practice"; goal?: string; topic?: string }} input */
  async function start(input) {
    await offerSetup()
    const session = Sessions.Routed()
    try {
      // The model of the session the command ran in; from the home screen the server's default.
      const model = session?.providerId && session.modelId ? { providerID: session.providerId, id: session.modelId, ...(session.variant ? { variant: session.variant } : {}) } : undefined
      const result = await call("start", { ...input, ...(session ? { directory: session.directory } : {}), ...(model ? { model } : {}) })
      startedHere.add(result.sessionID)
      Tabs.Open({ ...(session ? { server: session.serverId, directory: session.directory } : {}), sessionId: result.sessionID, focus: true })
      if (result.notice) Toast.Show({ title: "Mathesis", description: result.notice })
    } catch (error) {
      failed(error)
    }
  }

  /** @param {string} [input] */
  async function learn(input) {
    const goal = input?.trim()
    if (goal) return start({ kind: "learn", goal })
    /** @type {{ id: string; goal: string; ideas: number; due: number }[]} */
    let topics
    try {
      topics = (await call("topics")).topics
    } catch (error) {
      return failed(error)
    }
    const NEW = "\u0000new"
    const choice = await Dialog.SelectAsync({
      title: "Mathesis: learn",
      placeholder: "Search topics",
      options: [
        { value: NEW, label: "New topic…", description: "Learn something new" },
        ...topics.map((topic) => ({
          value: topic.id,
          label: topic.goal,
          description: `${topic.ideas} card${topic.ideas === 1 ? "" : "s"}${topic.due ? `, ${topic.due} due` : ""}`,
          group: "Continue",
        })),
      ],
    })
    if (choice == null) return
    if (choice !== NEW) return start({ kind: "learn", topic: choice })
    const typed = await Dialog.PromptAsync({ title: "What do you want to understand?", placeholder: "how binary search finds its bounds", confirmLabel: "Start" })
    if (typed?.trim()) return start({ kind: "learn", goal: typed.trim() })
  }

  /** @param {string} [input] */
  async function recall(input) {
    const topic = input?.trim()
    if (!topic) {
      const count = await call("due").catch(() => undefined)
      if (count?.due === 0) {
        return void Toast.Show({
          title: "Mathesis",
          description: count.next ? `No cards are due. Next review: ${count.next}.` : "No cards yet. Learn something with /learn first.",
        })
      }
    }
    return start({ kind: "recall", ...(topic ? { topic } : {}) })
  }

  /** Moves a topic and everything of it to the vault's trash, after the learner confirms. */
  async function forget(/** @type {{ id: string; goal: string; cards: number }} */ topic) {
    const sure = await Dialog.ConfirmAsync({
      title: `Forget “${topic.goal}”?`,
      body: `Its note, ${topic.cards} card${topic.cards === 1 ? "" : "s"}, session notes and review history move to the .trash folder in your vault. To bring the topic back, move the files back.`,
      confirmLabel: "Forget topic",
      destructive: true,
    })
    if (!sure) return
    try {
      const result = await call("forget", { topic: topic.id })
      Toast.Show({ title: "Topic forgotten", description: `Moved to ${result.trash}`, variant: "success" })
    } catch (error) {
      failed(error)
    }
  }

  async function status() {
    const session = Sessions.Routed()
    if (session) return Layout.OpenPanel("overview", { sessionId: session.id })
    try {
      const { text } = await call("status")
      await Dialog.AlertAsync({ title: "Mathesis", body: text })
    } catch (error) {
      failed(error)
    }
  }

  // Questions --------------------------------------------------------------------------------------------------

  /** Desktop and the TUI can share one server, and the first claim gets a question: only sessions open here are ours. */
  const isOpenHere = (/** @type {string} */ sessionId) =>
    startedHere.has(sessionId) || Sessions.Routed()?.id === sessionId || Sessions.Open().some((session) => session.id === sessionId)

  /**
   * Claims a question of a session open here and shows it. When another client (the TUI) claimed it first, it is
   * shown here as well: the first answer from either one counts, and the other closes its copy.
   * @param {string} questionID @param {string} [directory] @param {string} [sessionId]
   */
  async function claimAndShow(questionID, directory, sessionId) {
    const claim = await call("claim", { questionID }, directory)
    if (claim.accepted && claim.form && claim.sessionID) {
      await call("shown", { formID: claim.form.id }, directory)
      return show(claim.sessionID, claim.form, directory)
    }
    if (!sessionId) return
    /** @type {{ questions: { questionID: string; sessionID: string; form: Form }[] }} */
    const { questions: open } = await call("pending", { sessionID: sessionId }, directory)
    const question = open.find((candidate) => candidate.questionID === questionID)
    if (question) show(question.sessionID, question.form, directory)
  }

  /** Puts the question in front when its session is on screen; otherwise the learner is told where it waits. */
  function show(/** @type {string} */ sessionId, /** @type {Form} */ form, /** @type {string | undefined} */ directory) {
    questions.set(sessionId, { form, ...(directory ? { directory } : {}) })
    redraw()
    if (Sessions.Routed()?.id === sessionId) return Layout.OpenPanel("question", { sessionId })
    const session = Sessions.Get(sessionId)
    waiting.get(form.id)?.Dismiss()
    waiting.set(
      form.id,
      Toast.Show({
        title: "Mathesis asks you something",
        description: session?.title ? `In “${session.title}”.` : "A question is waiting in another session.",
        persistent: true,
        actions: [{ label: "Open", run: () => openSession(sessionId) }],
      }),
    )
    Notifications.Notify({ id: form.id, title: "Mathesis question", body: form.title, sessionId, onClick: () => openSession(sessionId) })
  }

  function openSession(/** @type {string} */ sessionId) {
    const session = Sessions.Get(sessionId)
    Tabs.Open({ ...(session ? { server: session.serverId, directory: session.directory } : {}), sessionId, focus: true })
    Layout.OpenPanel("question", { sessionId })
  }

  function closeQuestion(/** @type {string} */ formID) {
    waiting.get(formID)?.Dismiss()
    waiting.delete(formID)
    for (const [sessionId, question] of questions) if (question.form.id === formID) questions.delete(sessionId)
    redraw()
  }

  /** Questions asked while this window was closed, or before a reload: show them again. */
  async function recover() {
    const session = Sessions.Routed()
    if (!session) return
    /** @type {{ questions: { questionID: string; sessionID: string; claimed: boolean; form: Form }[] }} */
    const { questions: open } = await call("pending", {}, session.directory)
    for (const question of open) {
      if (!isOpenHere(question.sessionID)) continue
      if (!question.claimed) await claimAndShow(question.questionID, session.directory)
      else if (!questions.has(question.sessionID)) {
        questions.set(question.sessionID, { form: question.form, directory: session.directory })
        if (question.sessionID === session.id) Layout.OpenPanel("question", { sessionId: session.id })
      }
    }
    redraw()
  }

  /** Starts a new question with empty fields; a draft of the same question survives a redraw. */
  function prepare(/** @type {Form} */ form) {
    if (shownForm === form.id) return
    shownForm = form.id
    choices = {}
    answerEditor.SetText("")
    thinkingEditor.SetText("")
  }

  const textOf = (/** @type {Field} */ field) => (field.key === "thinking" ? thinkingEditor : answerEditor).Text()
  const valueOf = (/** @type {Form} */ form, /** @type {string} */ key) => {
    const field = form.fields.find((candidate) => candidate.key === key)
    return field?.options ? (choices[key] ?? "") : field ? textOf(field).trim() : ""
  }
  /** A field shows when its rules hold (the native form's `when`). */
  const active = (/** @type {Form} */ form, /** @type {Field} */ field) =>
    (field.when ?? []).every((rule) => (valueOf(form, rule.key) === String(rule.value)) === (rule.op === "eq"))
  const complete = (/** @type {Form} */ form) => form.fields.every((field) => !field.required || !active(form, field) || valueOf(form, field.key) !== "")

  /** @param {OpenQuestion} question */
  async function submit(question) {
    const form = question.form
    /** @type {Record<string, string>} */
    const answer = {}
    for (const field of form.fields) if (active(form, field)) answer[field.key] = valueOf(form, field.key)
    try {
      await call("relay", { formID: form.id, answer }, question.directory)
    } catch (error) {
      failed(error)
    }
  }

  /** @param {OpenQuestion} question */
  async function skip(question) {
    try {
      await call("relay", { formID: question.form.id, cancelled: true }, question.directory)
    } catch (error) {
      failed(error)
    }
  }

  // Drawing ----------------------------------------------------------------------------------------------------

  /** @param {OpenQuestion} question */
  function questionView(question) {
    const form = question.form
    prepare(form)
    /** @param {Field} field */
    const control = (field) => {
      if (field.options && field.key === "confidence") {
        return ui.segmented({
          key: `${field.key}-control`,
          items: field.options.map((option) => ({ id: option.value, label: option.label })),
          value: choices[field.key] ?? "",
          onChange: (/** @type {any} */ event) => {
            choices = { ...choices, [field.key]: String(event?.value ?? event) }
            redraw()
          },
        })
      }
      if (field.options) {
        // One row per option, as wide as the panel: the host's radio keeps its label on one line, which cut long
        // options off. The whole row is the target, and the text wraps.
        return ui.col(
          { key: `${field.key}-options`, gap: 6, w: "full" },
          field.options.map((option, index) => {
            const checked = choices[field.key] === option.value
            const choose = () => {
              choices = { ...choices, [field.key]: option.value }
              redraw()
            }
            const letter = option.value === DONT_KNOW ? "" : `${String.fromCharCode(65 + index)}.`
            return ui.row(
              {
                key: `${field.key}-${option.value}`,
                w: "full",
                gap: 10,
                px: 12,
                py: 9,
                radius: 8,
                align: "start",
                cursor: "pointer",
                role: "radio",
                label: option.label,
                selected: checked,
                fill: checked ? "accent-subtle" : "surface-1",
                hover: checked ? "accent-subtle" : "surface-hover",
                border: checked ? "border-focus" : "border-weak",
                onPress: choose,
              },
              [
                ui.icon(checked ? "circle-check-bold" : "circle", {
                  key: `${field.key}-${option.value}-mark`,
                  color: checked ? "accent" : "icon-weaker",
                  mt: 1,
                }),
                letter ? ui.text(letter, { key: `${field.key}-${option.value}-letter`, weight: "semibold", color: "text-weak", tabular: true }) : null,
                ui.text(option.label, {
                  key: `${field.key}-${option.value}-label`,
                  grow: 1,
                  shrink: true,
                  minW: 0,
                  wrap: true,
                  color: option.value === DONT_KNOW ? "text-weak" : "text-base",
                }),
              ],
            )
          }),
        )
      }
      return ui.field({
        key: `${field.key}-control`,
        editor: field.key === "thinking" ? thinkingEditor : answerEditor,
        multiline: true,
        w: "full",
        h: field.key === "thinking" ? 110 : 72,
        placeholder: field.placeholder ?? "",
      })
    }
    return ui.col({ key: "question", w: "full", h: "full" }, [
      ui.col({ key: "question-body", grow: 1, scrollY: true, pad: 16, gap: 18 }, [
        ui.markdown({ key: "question-title", source: form.title, selectable: true, w: "full" }),
        ...form.fields
          .filter((field) => active(form, field))
          .map((field) =>
            ui.col({ key: `field-${field.key}`, gap: 6 }, [
              ui.text(field.title ?? field.key, { key: `${field.key}-title`, weight: "semibold" }),
              field.description ? ui.text(field.description, { key: `${field.key}-description`, color: "text-weak", size: 12 }) : null,
              control(field),
            ]),
          ),
      ]),
      ui.divider({ key: "question-divider" }),
      ui.row({ key: "question-actions", px: 16, py: 12, gap: 8, justify: "end" }, [
        ui.button({ key: "skip", text: "Skip", variant: "ghost-muted", onPress: () => void skip(question) }),
        ui.button({ key: "submit", text: "Submit", variant: "primary", disabled: !complete(form), onPress: () => void submit(question) }),
      ]),
    ])
  }

  /**
   * The plan as a drawn map: one card per step, foundations on top, a line where a step needs another. Lines from a
   * step the learner holds are solid, the rest dashed. The layout comes from the server (src/plan-layout.ts).
   * @param {PlanMap} map @param {(Step & { title: string })[]} steps @param {number} available
   */
  function mapView(map, steps, available) {
    const scale = Math.min(1, available / map.width)
    const byN = new Map(steps.map((step) => [step.n, step]))
    const learned = (/** @type {number} */ n) => ["held", "due"].includes(byN.get(n)?.mark ?? "")
    /** @type {CanvasOp[]} */
    const shapes = map.edges.map((edge) => ({
      kind: "path",
      d: edge.path,
      stroke: learned(edge.from) ? "status-success" : "border-strong",
      strokeWidth: 1.5,
      ...(learned(edge.from) ? {} : { dash: [4, 4] }),
    }))
    const width = map.width * scale
    const height = map.height * scale
    return ui.box({ key: "map", w: width, h: height, mx: Math.max(0, (available - width) / 2) }, [
      ui.canvas({ key: "map-lines", w: width, h: height, viewBox: [map.width, map.height], shapes, pin: { left: 0, top: 0 } }),
      ...map.nodes.map((node) => {
        const step = byN.get(node.n)
        if (!step) return null
        const mark = MARKS[step.mark] ?? MARKS.none
        return ui.row(
          {
            key: `node-${node.n}`,
            pin: { left: node.x * scale, top: node.y * scale },
            w: map.nodeWidth * scale,
            h: map.nodeHeight * scale,
            gap: 8,
            px: 10,
            radius: 10,
            align: "center",
            clip: 10,
            fill: step.mark === "held" ? "status-success-bg" : step.mark === "due" ? "status-warning-bg" : step.mark === "current" ? "accent-subtle" : "surface-1",
            border: step.mark === "current" ? "border-focus" : "border-weak",
            borderWidth: step.mark === "current" ? 2 : 1,
            help: `${step.title}: ${mark.label}${step.needs ? ` (${step.needs})` : ""}`,
          },
          [
            step.mark === "held"
              ? ui.icon("circle-check", { key: `node-${node.n}-icon`, color: "status-success" })
              : ui.text(String(step.n), { key: `node-${node.n}-n`, size: 11, weight: "semibold", tabular: true, color: step.mark === "none" ? "text-weaker" : "text-base" }),
            ui.text(step.title, {
              key: `node-${node.n}-title`,
              size: 12,
              lineHeight: 16,
              wrap: true,
              maxLines: 2,
              grow: 1,
              shrink: true,
              minW: 0,
              color: step.mark === "none" ? "text-weak" : "text-base",
            }),
          ],
        )
      }),
    ])
  }

  /** @param {View} view @param {number} paneWidth */
  function planView(view, paneWidth) {
    const steps = view.rows.flatMap((row) => (row.step ? [{ ...row.step, title: row.text }] : []))
    const notes = view.rows.filter((row) => !row.step && !row.plan && row.text)
    const progress = view.progress
    /** @type {import("@opencode/ui").Node[]} */
    const children = [ui.text(view.title.replace(/^Mathesis: /, ""), { key: "plan-title", size: 15, weight: "semibold", selectable: true })]
    if (progress && progress.total) {
      children.push(
        ui.col({ key: "progress", gap: 4 }, [
          ui.progressBar({ key: "progress-bar", value: progress.learned, max: progress.total, tone: "success" }),
          ui.text(`${progress.learned} of ${progress.total} learned`, { key: "progress-text", color: "text-weak", size: 12 }),
        ]),
      )
    }
    if (view.map && steps.length) {
      children.push(
        ui.segmented({
          key: "plan-mode",
          items: [
            { id: "map", label: "Map" },
            { id: "list", label: "List" },
          ],
          value: planMode,
          onChange: (/** @type {any} */ event) => {
            planMode = String(event?.value ?? event)
            redraw()
          },
        }),
      )
    }
    if (view.map && steps.length && planMode === "map") {
      children.push(mapView(view.map, steps, paneWidth - 32))
      const used = Object.entries(MARKS).filter(([mark]) => steps.some((step) => step.mark === mark))
      if (used.length > 1) {
        children.push(
          ui.row(
            { key: "legend", gap: 6, wrap: true, justify: "center", mt: 4 },
            used.map(([mark, look]) => ui.badge({ key: `legend-${mark}`, text: look.label, variant: look.badge })),
          ),
        )
      }
    }
    let layer = ""
    for (const step of planMode === "map" && view.map ? [] : steps) {
      if (step.layer && step.layer !== layer) {
        layer = step.layer
        children.push(ui.text(layer.toUpperCase(), { key: `layer-${step.n}`, size: 11, weight: "semibold", color: "text-weaker", mt: 6 }))
      }
      const mark = MARKS[step.mark] ?? MARKS.none
      children.push(
        ui.row(
          {
            key: `step-${step.n}`,
            gap: 10,
            pad: 10,
            radius: 8,
            align: "center",
            fill: step.mark === "current" ? "accent-subtle" : "surface-1",
            border: step.mark === "current" ? "border-focus" : "border-weak",
          },
          [
            step.mark === "held"
              ? ui.icon("circle-check", { key: `step-${step.n}-icon`, color: "status-success" })
              : ui.text(String(step.n), { key: `step-${step.n}-n`, tabular: true, weight: "semibold", color: "text-weak", w: 16 }),
            ui.col({ key: `step-${step.n}-text`, grow: 1, gap: 2 }, [
              ui.text(step.title, { key: `step-${step.n}-title`, color: step.mark === "none" ? "text-weak" : "text-base" }),
              step.needs ? ui.text(step.needs, { key: `step-${step.n}-needs`, size: 11, color: "text-weaker" }) : null,
            ]),
            step.mark === "none" ? null : ui.badge({ key: `step-${step.n}-badge`, text: mark.label, variant: mark.badge }),
          ],
        ),
      )
    }
    if (notes.length) {
      children.push(ui.divider({ key: "notes-divider", mt: 8 }))
      for (const [index, row] of notes.entries()) {
        children.push(
          ui.text(row.text, {
            key: `note-${index}`,
            pl: row.depth * 12,
            ...(row.tone === "heading" ? { weight: "semibold", mt: 6 } : { color: "text-weak", size: 12 }),
          }),
        )
      }
    }
    return ui.col({ key: "plan", w: "full", h: "full", scrollY: true, pad: 16, gap: 8 }, children)
  }

  const loadingView = () =>
    ui.row({ key: "loading", pad: 16, gap: 8, align: "center" }, [ui.loader({ key: "loader" }), ui.text("Loading…", { key: "loading-text", color: "text-weak" })])

  /** @param {string} title @param {import("@opencode/ui").Node | null} body @param {string} [note] */
  const section = (title, body, note) =>
    ui.col({ key: `section-${title}`, gap: 8, w: "full", pad: 12, radius: 10, fill: "surface-1", border: "border-weak" }, [
      ui.row({ key: `section-${title}-head`, gap: 8, align: "center" }, [
        ui.text(title, { key: `section-${title}-title`, weight: "semibold", grow: 1 }),
        note ? ui.text(note, { key: `section-${title}-note`, size: 11, color: "text-weaker" }) : null,
      ]),
      body,
    ])

  /** @param {string} key @param {string} value @param {string} label @param {Color} [color] */
  const metric = (key, value, label, color) =>
    ui.col({ key: `metric-${key}`, gap: 2, pad: 12, radius: 10, fill: "surface-1", border: "border-weak" }, [
      ui.text(value, { key: `metric-${key}-value`, size: 22, weight: "semibold", tabular: true, ...(color ? { color } : {}) }),
      ui.text(label, { key: `metric-${key}-label`, size: 11, color: "text-weak" }),
    ])

  /** The learner's dashboard: what is due, what they did, how calibrated they are, and every topic. Desktop only. */
  function overviewView(/** @type {Overview} */ o, /** @type {number} */ paneWidth) {
    const columns = paneWidth >= 560 ? 4 : 2
    const percent = (/** @type {number} */ value) => `${Math.round(value * 100)}%`
    const answered = o.activity.reduce((sum, row) => sum + row.answers, 0)
    return ui.col({ key: "overview", w: "full", h: "full", scrollY: true, pad: 16, gap: 12 }, [
      ui.text("Mathesis", { key: "overview-title", size: 15, weight: "semibold" }),
      ui.box({ key: "metrics", cols: columns, gap: 8, w: "full" }, [
        metric("due", String(o.due), "due today", o.due ? "status-warning" : undefined),
        metric("cards", String(o.cards), "cards"),
        metric("retention", o.retention === undefined ? "–" : percent(o.retention), "remembered (30 days)"),
        metric("streak", String(o.streak), o.streak === 1 ? "day in a row" : "days in a row"),
      ]),
      section(
        "Due in the next two weeks",
        ui.chart({
          key: "forecast",
          kind: "bar",
          height: 140,
          labels: o.forecast.map((row) => dayLabel(row.day)),
          series: [{ name: "Due", values: o.forecast.map((row) => row.due), color: "status-warning" }],
        }),
        "today includes overdue",
      ),
      section(
        "Answers per day",
        answered
          ? ui.chart({
              key: "activity",
              kind: "bar",
              height: 140,
              labels: o.activity.map((row) => dayLabel(row.day)),
              series: [
                { name: "Right", values: o.activity.map((row) => row.right), color: "status-success" },
                { name: "Not right", values: o.activity.map((row) => row.answers - row.right), color: "border-strong" },
              ],
            })
          : ui.text("No answers in the last 30 days.", { key: "activity-empty", color: "text-weak" }),
        "last 30 days",
      ),
      o.calibration.length
        ? section(
            "Calibration",
            ui.col({ key: "calibration", gap: 6, w: "full" }, [
              ui.chart({
                key: "calibration-chart",
                kind: "bar",
                height: 140,
                range: [0, 100],
                labels: o.calibration.map((row) => `${row.confidence}%`),
                series: [
                  { name: "You said", values: o.calibration.map((row) => row.confidence), color: "border-strong" },
                  { name: "You were right", values: o.calibration.map((row) => Math.round(row.rate * 100)), color: "accent" },
                ],
              }),
              ui.text("Each pair: the confidence you gave, and how often you were right when you gave it.", { key: "calibration-help", size: 11, color: "text-weaker", wrap: true }),
            ]),
            `${o.calibration.reduce((sum, row) => sum + row.answers, 0)} answers`,
          )
        : null,
      o.topics.length
        ? section(
            "Topics",
            ui.col(
              { key: "topics", gap: 4, w: "full" },
              o.topics.map((topic) =>
                ui.row({ key: `topic-${topic.id}`, gap: 4, align: "center", w: "full" }, [
                ui.row(
                  { key: `topic-${topic.id}-open`, gap: 10, pad: 8, radius: 8, align: "center", hover: "surface-hover", cursor: "pointer", grow: 1, shrink: true, minW: 0, help: topic.due ? "Review this topic" : "Continue this topic", onPress: () => void (topic.due ? start({ kind: "recall", topic: topic.id }) : start({ kind: "learn", topic: topic.id })) },
                  [
                    ui.col({ key: `topic-${topic.id}-text`, grow: 1, shrink: true, minW: 0, gap: 4 }, [
                      ui.text(topic.goal, { key: `topic-${topic.id}-goal`, wrap: true, maxLines: 2 }),
                      topic.planned
                        ? ui.progressBar({ key: `topic-${topic.id}-bar`, value: topic.learned ?? 0, max: topic.planned, tone: "success", height: 4 })
                        : null,
                    ]),
                    ui.text(`${topic.cards} card${topic.cards === 1 ? "" : "s"}`, { key: `topic-${topic.id}-cards`, size: 12, color: "text-weak", tabular: true }),
                    topic.due ? ui.badge({ key: `topic-${topic.id}-due`, text: `${topic.due} due`, variant: "warning" }) : null,
                  ],
                ),
                ui.iconButton({ key: `topic-${topic.id}-forget`, icon: "archive", label: "Forget this topic", help: "Forget this topic", variant: "ghost-muted", size: "small", onPress: () => void forget(topic) }),
                ]),
              ),
            ),
            "click to review or continue",
          )
        : null,
    ])
  }

  // Contributions ----------------------------------------------------------------------------------------------

  ctx.AddPanel({
    id: "overview",
    title: "Overview",
    description: "Mathesis: what is due, your activity and calibration",
    icon: "checklist",
    render: (view, props) =>
      view.Memo("overview", `${changed.Version()}:${Math.round(props.width)}`, () => {
        if (!overviewData) {
          task.defer(() => void loadOverview())
          return loadingView()
        }
        return overviewView(overviewData, props.width)
      }),
  })

  ctx.AddPanel({
    id: "plan",
    title: "Mathesis",
    description: "The plan, your progress and what is due",
    icon: "brain",
    render: (view, props) =>
      view.Memo(`plan-${props.sessionId}`, `${changed.Version()}:${Math.round(props.width)}`, () => {
        const perRow = perRowFor(props.width)
        const shown = views.get(`${props.sessionId}:${perRow}`)
        if (!shown) {
          task.defer(() => void loadView(props.sessionId, perRow))
          return loadingView()
        }
        return planView(shown, props.width)
      }),
  })

  ctx.AddPanel({
    id: "question",
    title: "Question",
    description: "Mathesis asks here",
    icon: "bubble-5",
    launcher: false,
    render: (view, props) =>
      view.Memo(
        `question-${props.sessionId}`,
        `${changed.Version()}:${answerEditor.Version()}:${thinkingEditor.Version()}`,
        () => {
          const question = questions.get(props.sessionId)
          if (!question) return ui.text("Nothing to answer right now. The next question opens here.", { key: "idle", pad: 16, color: "text-weak" })
          return questionView(question)
        },
      ),
  })

  ctx.AddComposerPill({
    id: "due",
    show: () => (due ? { label: `${due} due`, icon: "clock", tone: "warning", title: "Mathesis: start the review" } : null),
    run: () => void recall(),
  })

  /** @param {string} id @param {string} title @param {string} slash @param {(input?: string) => unknown} run @param {Partial<CommandSpec>} [more] */
  const command = (id, title, slash, run, more = {}) =>
    ctx.AddCommand({ id, title, group: "Mathesis", section: "session", slash: { name: slash, arguments: true }, run: (input) => void run(input), ...more })
  command("learn", "Mathesis: learn a topic", "learn", learn)
  command("recall", "Mathesis: spaced review of due cards", "recall", recall)
  command("practice", "Mathesis: practice with what you hold", "practice", (input) => start({ kind: "practice", ...(input?.trim() ? { topic: input.trim() } : {}) }))
  command("status", "Mathesis: status", "mathesis", status, { slash: { name: "mathesis" } })
  command("setup", "Mathesis: setup", "mathesis-setup", setup, { slash: { name: "mathesis-setup" } })
  command("forget", "Mathesis: forget a topic", "mathesis-forget", async (input) => {
    /** @type {{ id: string; goal: string; ideas: number }[]} */
    let topics
    try {
      topics = (await call("topics")).topics
    } catch (error) {
      return failed(error)
    }
    const id =
      input?.trim() ||
      (await Dialog.SelectAsync({
        title: "Mathesis: forget a topic",
        placeholder: "Search topics",
        options: topics.map((topic) => ({ value: topic.id, label: topic.goal, description: `${topic.ideas} card${topic.ideas === 1 ? "" : "s"}` })),
      }))
    const topic = topics.find((candidate) => candidate.id === id)
    if (id && !topic) return failed(`There is no topic "${id}".`)
    if (topic) await forget({ id: topic.id, goal: topic.goal, cards: topic.ideas })
  })
  ctx.AddCommand({
    id: "panel",
    title: "Mathesis: toggle the plan",
    group: "Mathesis",
    section: "session",
    bind: "mod+shift+m",
    requiresSession: true,
    run: () => Layout.TogglePanel("plan"),
  })

  // Events -----------------------------------------------------------------------------------------------------

  Server.OnEvent("rpc.mathesis.").Connect((event) => {
    const name = event.type.slice("rpc.mathesis.".length)
    const raw = /** @type {any} */ (event.data)
    const data = raw && typeof raw === "object" && raw.sessionID == null && raw.data ? raw.data : (raw ?? {})
    if (name === "questionAsked") {
      const claim = () => void claimAndShow(data.questionID, event.directory, data.sessionID).catch(failed)
      if (isOpenHere(data.sessionID)) claim()
      else task.delay(CLAIM_GRACE_SECONDS, () => isOpenHere(data.sessionID) && claim())
    } else if (name === "questionClosed") {
      closeQuestion(data.formID)
    } else if (name === "planUpdated") {
      invalidate()
      // The learner confirms the plan, so it comes to the front, unless a question is open there.
      if (Sessions.Routed()?.id === data.sessionID && !questions.has(data.sessionID)) Layout.OpenPanel("plan", { sessionId: data.sessionID })
    } else invalidate()
  })
  Server.Connected.Connect((up) => {
    if (!up) return
    invalidate()
    void recover().catch(() => {})
  })
  Sessions.RoutedChanged.Connect(() => {
    redraw()
    void recover().catch(() => {})
  })
  setInterval(() => void refreshDue(), DUE_REFRESH_SECONDS * 1000)
  void refreshDue()
  void recover().catch(() => {})
})
