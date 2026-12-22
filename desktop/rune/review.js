// @ts-check
/* global task */

const ui = require("@opencode/ui")
const metrics = require("./ui-metrics").review

const muted = Object.freeze({ size: 12, color: "text-weak", wrap: true, shrink: true })
const body = Object.freeze({ size: metrics.body, wrap: true, shrink: true })
const row = Object.freeze({ w: "full", minW: 0, gap: 8, align: "center", wrap: true })

/** @typedef {{ id: string, server: string, directory: string }} ReviewScope */
/** @typedef {{ projectDirectory?: string, taskID: string, reference?: string, request?: { mode?: string, planID?: string, attemptID?: string, file?: string }, pinned?: boolean }} ReviewOpen */

/** @param {WindowContext} ctx @returns {(session: ReviewScope|any, open: ReviewOpen) => void} */
function registerReview(ctx) {
  const { Diff, Layout, Menu, Server, Sessions } = ctx.services
  const changed = ctx.CreateSignal()
  /** @type {{id:string,serverId:string,directory:string}|undefined} */
  let target
  /** @type {any} */
  let comparison
  /** @type {any[]} */
  let files = []

  /** @type {any} */ let impact
  /** @type {any[]} */ let findings = []
  /** @type {any[]} */ let integrations = []
  let slice = "head"
  let taskID = "",
    mode = "task",
    requestedFile = "",
    requestedAttemptID = "",
    requestedPlanID = ""
  let error = "",
    notice = "",
    integrationID = "",
    afterPath = ""
  let request = 0,
    busy = false,
    checked = false
  const expanded = new Set()
  /** @param {ReviewScope|any} session @param {ReviewOpen} open */
  function openReview(session, open) {
    const directory = session?.directory || session?.location?.directory
    const serverId = session?.serverId || session?.server?.id || session?.server
    if (!session?.id || !directory || !serverId || !open?.taskID) return
    target = {
      id: session.id,
      serverId,
      directory,
    }
    taskID = String(open.taskID)
    slice = "head"
    mode = open.request?.mode ?? "task"
    requestedFile = open.request?.file ?? ""
    requestedAttemptID = open.request?.attemptID ?? ""
    requestedPlanID = open.request?.planID || ""
    integrationID = ""
    Layout.OpenPanel("review", { sessionId: target.id })
    void load()
  }
  /** @param {string} method @param {object} input */
  async function rpc(method, input, service = "lazers.codeReview") {
    if (!target) throw new Error("Review has no project session")
    const result = await Server.RpcAsync(service, method, input, {
      server: target.serverId,
      directory: target.directory,
      timeout: 30,
    })
    if (!result.ok || !result.json || !("output" in result.json))
      throw new Error(result.error || "OpenCode could not load the review (" + result.status + ").")
    return result.json.output
  }

  /** @param {string} method @param {object} extra */
  function read(method, extra) {
    return rpc(method, {
      sessionID: target?.id,
      comparisonID: comparison.identity.comparisonID,
      limit: 100,
      ...(method === "semantic" ? { side: slice, highlightSignatures: true } : {}),
      ...extra,
    })
  }

  /** @param {"files"|"semantic"|"findings"} method */
  async function more(method) {
    if (busy || !target) return
    const token = request
    busy = true
    error = ""
    changed.Fire()
    try {
      const page = await read(
        method,
        method === "files"
          ? { side: slice, changedOnly: true, afterPath }
          : method === "semantic"
            ? { cursor: impact.nextCursor }
            : {},
      )
      if (token !== request || task.signal.aborted) return
      if (method === "files") {
        files = files.concat(page.files)
        afterPath = page.nextPath || ""
      } else if (method === "semantic") {
        impact.sections = impact.sections.concat(page.sections)
        if (impact.graph.filesScanned === 0) impact.graph = page.graph
        else {
          impact.graph.relations = impact.graph.relations.concat(page.graph.relations)
          if (page.graph.coverage === "partial") impact.graph.coverage = "partial"
        }
        impact.nextCursor = page.nextCursor
      } else {
        checked = true
        findings = page.findings
      }
    } catch (cause) {
      if (token === request) error = String(cause)
    } finally {
      if (token === request) {
        busy = false
        changed.Fire()
      }
    }
  }
  async function load() {
    if (!target || !taskID) return
    pendingPath = ""
    const reviewTarget = target
    const token = ++request
    comparison = impact = undefined
    files = []
    findings = []
    integrations = []
    expanded.clear()
    checked = false
    afterPath = ""
    busy = true
    error = ""
    notice = ""
    changed.Fire()
    try {
      const history = await rpc("history", { sessionID: reviewTarget.id, taskID, limit: 50 })
      if (token !== request || task.signal.aborted) return
      const revisions = Array.isArray(history?.revisions) ? history.revisions : []
      const artifacts = revisions.filter((/** @type {any} */ item) => item.artifactRevision)
      /** @type {any} */
      const input = { sessionID: reviewTarget.id, taskID, mode }
      if (mode === "attempt") input.attemptID = requestedAttemptID || artifacts.at(-1)?.attemptID
      if (mode === "live" && requestedAttemptID) input.attemptID = requestedAttemptID
      if (mode === "since" && artifacts.length > 1) {
        input.baseAttemptID = artifacts.at(-2).attemptID
        input.headAttemptID = artifacts.at(-1).attemptID
      }
      if (mode === "plan") {
        const planID = requestedPlanID || (artifacts.at(-1)?.planID ?? revisions.at(-1)?.planID)
        if (!planID) throw new Error("This task has no plan comparison available.")
        input.planID = planID
      }
      if ((mode === "attempt" && !input.attemptID) || (mode === "since" && artifacts.length < 2))
        throw new Error("This task has no attempt with recorded work yet.")

      const resolved = integrationID
        ? (
            await rpc(
              "resolve",
              { sessionID: reviewTarget.id, taskID, integrationID },
              "lazers.codeReviewIntegrations",
            )
          ).comparison
        : await rpc("resolve", input)
      if (token !== request || task.signal.aborted) return
      if (!resolved?.available)
        throw Error(resolved?.unavailableReason || "This comparison is unavailable.")
      void rpc(
        "list",
        { sessionID: reviewTarget.id, taskID, limit: 50 },
        "lazers.codeReviewIntegrations",
      )
        .then((result) => {
          if (token === request) {
            integrations = result.integrations
            changed.Fire()
          }
        })
        .catch(() => {})
      comparison = resolved
      const [inventory, page] = await Promise.all([
        read("files", { side: slice, changedOnly: true }),
        read("semantic", {}).catch(() => null),
      ])
      if (token !== request || task.signal.aborted) return
      files = inventory.files
      afterPath = inventory.nextPath || ""
      impact = page
      if (!impact) error = "Declaration analysis failed. You can still inspect the changed files."
    } catch (cause) {
      if (token === request && !task.signal.aborted) {
        comparison = undefined
        error = String(cause instanceof Error ? cause.message : cause)
      }
    } finally {
      if (token === request && !task.signal.aborted) {
        busy = false
        changed.Fire()
      }
    }
  }

  async function chooseMode() {
    const token = request
    const picked = await Menu.OpenAsync({
      anchorKey: "review-mode",
      label: "Review comparison",
      items: ["task", "attempt", "since", "plan"].map((value) => ({
        id: value,
        title: value[0].toUpperCase() + value.slice(1),
        checked: value === mode,
      })),
    })
    if (token === request && picked && (picked !== mode || integrationID)) {
      integrationID = ""
      slice = "head"
      mode = picked
      requestedAttemptID = ""
      void load()
    }
  }

  async function chooseIntegration() {
    if (!target || !integrations.length || busy) return
    const reviewTarget = target
    const picked = await Menu.OpenAsync({
      anchorKey: "review-integration",
      label: "Integrated comparison",
      items: integrations.map((/** @type {any} item */ item) => ({
        id: item.id,
        title: item.target?.pullRequest?.number
          ? "PR #" + item.target.pullRequest.number
          : "Integration " + String(item.id).slice(0, 8),
        detail: item.lineage,
      })),
    })
    if (!picked || target !== reviewTarget) return
    slice = "head"
    integrationID = picked
    mode = "task"
    void load()
  }
  async function markReviewed() {
    if (!target || !comparison || busy || afterPath) return
    const reviewTarget = target
    busy = true
    error = ""
    changed.Fire()
    try {
      const output = await rpc("markReviewed", {
        sessionID: reviewTarget.id,
        comparisonID: comparison.identity.comparisonID,
        requestID: crypto.randomUUID(),
      })
      if (target !== reviewTarget) return
      if (!output || typeof output !== "object")
        throw new Error("Review acknowledgement was invalid")
      notice = "Comparison marked reviewed."
    } catch (cause) {
      if (target === reviewTarget) error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (target === reviewTarget) busy = false
      changed.Fire()
    }
  }

  const changes = ctx.services.Contracts.Use("review.changes")
  // Opening a dormant Review panel starts its provider asynchronously.
  let pendingPath = ""
  function focusPending() {
    const review = changes.Get()
    if (!target || !pendingPath || !review?.focus) return
    const path = pendingPath
    pendingPath = ""
    review.focus(target.id, path)
  }
  changes.Changed.Connect(focusPending)
  /** @param {string} path @param {number} [startLine] */
  function openFile(path, startLine) {
    if (!target) return
    pendingPath = ""
    const sid = target.id
    if (!path) return Layout.OpenPanel("review:changes", { sessionId: sid })
    const review = changes.Get()
    const files =
      review?.ready?.(sid) === false ? Diff.Files(sid) : (review?.diffs?.(sid) ?? Diff.Files(sid))
    if (
      files.some((/** @type {DiffFile} */ file) => file.path === path) &&
      changes.State() !== "failed"
    ) {
      pendingPath = path
      if (!review) Layout.OpenPanel("review:changes", { sessionId: sid })
      return focusPending()
    }
    ctx.services.Workspace.OpenFile(sid, path, {
      preview: true,
      ...(startLine ? { startLine } : {}),
    })
  }
  /** @param {any} v @param {number} width */
  function render(v, width) {
    const strong = "text-strong",
      accent = "text-interactive"
    /** @type {(s:string,c?:string)=>any} */
    const code = (s, c = strong) =>
      v.text(s, { size: 12, mono: true, wrap: true, shrink: true, color: c })
    // Rune's native code block has no per-range fills. Use theme-colored
    // inline runs only when Difftastic located edits in the safe signature.
    /** @param {string} content @param {string} path @param {[number,number][]|undefined} edits @param {boolean} removed */
    function signature(content, path, edits, removed) {
      const language = path.slice(path.lastIndexOf(".") + 1).toLowerCase()
      if (!edits) return v.code({ content, language, w: "full", wrap: true })
      const fill = removed ? "status-danger-bg" : "status-success-bg"
      /** @type {UiNode[]} */
      const words = []
      /** @type {UiNode[]} */
      let fragments = []
      // Keep unmarked punctuation next to the edited word when a line wraps.
      function flush() {
        if (!fragments.length) return
        words.push(
          fragments.length === 1
            ? fragments[0]
            : v.row({ gap: 0, align: "center", minW: 0, shrink: true }, fragments),
        )
        fragments = []
      }
      let cursor = 0
      /** @param {string} part @param {boolean} marked */
      function append(part, marked) {
        for (const word of part.match(/\s+|\S+/g) || []) {
          if (!word.trim()) {
            flush()
            continue
          }
          const runs = (word.match(/[a-zA-Z_$][\w$]*|[^a-zA-Z_$]+/g) || []).map((text) => ({
            text,
            mono: true,
            size: 13,
            color: marked
              ? strong
              : /^(export|pub|async|fn|function|const|def|mut|impl|self|private|public|static|readonly|type|class|interface)$/.test(
                    text,
                  )
                ? "markdown-code"
                : /^(?:[A-Z]|string$|number$|boolean$|void$|bool$|str$|[iu](?:size|8|16|32|64|128)$)/.test(
                      text,
                    )
                  ? accent
                  : "text-base",
          }))
          fragments.push(
            v.box({ radius: 3, py: 1, ...(marked ? { fill } : {}), shrink: true, minW: 0 }, [
              v.rich(runs, { mono: true, size: 13, wrap: true, shrink: true }),
            ]),
          )
        }
      }
      for (const [start, end] of edits) {
        append(content.slice(cursor, start), false)
        append(content.slice(start, end), true)
        cursor = end
      }
      append(content.slice(cursor), false)
      flush()
      return v.row({ w: "full", wrap: true, gap: 7, align: "center", py: 4 }, words)
    }
    /** @type {(s:string)=>any} */
    const hint = (s) => v.text(s, muted)
    /** @type {(s:string)=>any} */
    const head = (s) => v.text(s, { size: 13, color: strong, weight: "semibold", wrap: true })
    const gap = () => v.box({ grow: 1 })
    const line = () => v.box({ w: "full", h: 1, fill: "border-weak" })
    /** @type {(s:string,fn:()=>void,key?:string)=>any} */
    const button = (text, onPress, key) =>
      v.button({ text, onPress, key, variant: "ghost", disabled: busy })
    /** @type {(id:string)=>void} */
    const toggle = (id) => {
      if (expanded.has(id)) expanded.delete(id)
      else expanded.add(id)
      changed.Fire()
    }
    const shell = {
      key: "review",
      w: "full",
      h: "full",
      scrollY: true,
      minW: 0,
      pad: width < 400 ? 12 : 16,
      gap: 14,
    }
    if (!target)
      return v.col(shell, [
        head("Task changes"),
        hint("Open Changes from a task or a Radar assignment to inspect its code."),
      ])
    const toolbar = v.row(row, [
      head(comparison?.taskReference || "Changes"),
      gap(),
      button(
        integrationID ? "Integrated" : mode[0].toUpperCase() + mode.slice(1),
        chooseMode,
        "review-mode",
      ),
      integrations.length ? button("Integrations", chooseIntegration, "review-integration") : null,
      button("Refresh", load),
    ])
    const warning = error
      ? v.col({ gap: 6 }, [
          v.text(error, { ...body, color: "status-danger" }),
          button("Retry", load),
        ])
      : null
    if (!comparison || (!impact && busy && !files.length))
      return v.col(shell, [toolbar, warning, busy ? hint("Reading task revisions…") : null])
    const { baseRevision, headRevision } = comparison.identity
    /** @param {string} key @param {string} path @param {number} [startLine] @param {string} [detail] */
    function fileLink(key, path, startLine, detail = "") {
      const label = path + (startLine ? ":" + startLine : "")
      return v.row(
        {
          key,
          role: "link",
          label,
          cursor: "pointer",
          gap: 6,
          align: "center",
          minW: 0,
          wrap: true,
          onPress: () => openFile(path, startLine),
        },
        [v.text(label, { ...muted, color: accent }), detail ? hint(detail) : null],
      )
    }
    /** @type {any[]} */
    const symbols = [...(impact?.sections || [])]
    // Radar deep links bring the requested declaration to the front of its group.
    if (requestedFile) {
      /** @param {any} item */
      const match = (item) => Number((item.headPath || item.basePath) === requestedFile)
      symbols.sort((/** @type {any} */ a, /** @type {any} */ b) => match(b) - match(a))
    }
    /** @type {any[]} */
    const relations = impact?.graph.relations || []
    const groups = [
      ["sig", "Signature", "status-warning"],
      ["body", "Body", "text-interactive"],
      ["new", "Added", "status-success"],
      ["removed", "Removed", "status-danger"],
      ["moved", "Moved", "text-base"],
      ["renamed", "Renamed", "text-base"],
      ["format", "Format", "text-weak"],
    ]
      .map(([id, name, color]) => ({
        id,
        name,
        color,
        items: symbols.filter((s) => s.change === id),
      }))
      .filter((g) => g.items.length)
    /** @param {any} s */
    function declaration(s) {
      const path = s.headPath || s.basePath
      const before = s.baseSymbol?.signature,
        after = s.headSymbol?.signature
      const inline = s.baseSymbol?.edits || s.headSymbol?.edits
      const range = s.headRange || s.baseRange
      const open = expanded.has(s.id)
      const callers = relations.filter((edge) => edge.targetID === s.id)
      const calls = callers.filter((e) => e.kind === "call").length
      return v.col({ key: s.id, gap: 7, pad: 11, fill: "surface-1", radius: 8 }, [
        v.row({ ...row, key: "inspect-" + s.id, onPress: () => toggle(s.id) }, [
          code(s.headSymbol?.qualifiedName || s.name),
          gap(),
          hint(
            (calls ? calls + (calls === 1 ? " caller · " : " callers · ") : "") +
              s.symbolKind +
              (open ? "  −" : "  +"),
          ),
        ]),
        fileLink("source-" + s.id, path, range.startLine),
        s.change === "moved"
          ? v.row(row, [
              hint("From"),
              fileLink("previous-" + s.id, s.basePath, s.baseRange?.startLine),
            ])
          : null,
        s.change === "renamed" ? hint("Previously " + s.baseSymbol?.qualifiedName) : null,
        ...(s.change === "sig" || open
          ? [
              before && before !== after
                ? v.col({ gap: 3 }, [
                    hint("Before"),
                    signature(
                      before,
                      s.basePath || path,
                      inline ? (s.baseSymbol?.edits ?? []) : undefined,
                      true,
                    ),
                  ])
                : null,
              after
                ? v.col({ gap: 3 }, [
                    hint("After"),
                    signature(
                      after,
                      s.headPath || path,
                      inline ? (s.headSymbol?.edits ?? []) : undefined,
                      false,
                    ),
                  ])
                : null,
            ]
          : []),
        ...(open
          ? [
              ...callers.map((e) =>
                v.col({ gap: 2 }, [
                  code(e.callerName + (e.kind === "call" ? "  →  " : "  ·  ") + s.name),
                  fileLink(
                    "ref-" + e.id,
                    e.callerPath,
                    e.callerStartLine,
                    e.references +
                      (e.kind === "call"
                        ? e.references === 1
                          ? " call"
                          : " calls"
                        : e.references === 1
                          ? " reference"
                          : " references"),
                  ),
                ]),
              ),
            ]
          : []),
      ])
    }
    const targets = new Set(symbols.map((s) => s.id))
    const edges = relations.filter((e) => targets.has(e.targetID) && e.kind === "call")
    const branches = new Map()
    for (const e of edges) {
      const key = e.callerPath + ":" + e.callerStartLine + ":" + e.callerName
      if (!branches.has(key)) branches.set(key, [])
      branches.get(key).push(e)
    }
    const signatures = new Set(symbols.filter((s) => s.change === "sig").map((s) => s.id))
    /** @param {any[]} list */
    function rank(list) {
      return (
        (list[0].status === "unknown" ? 0 : 10000) +
        (list.some((edge) => signatures.has(edge.targetID)) ? 1000 : 0) +
        list.length
      )
    }
    const trees = [...branches.values()].sort((a, b) => rank(b) - rank(a))
    const graph = v.col({ w: "full", gap: 9 }, [
      v.row(row, [
        head("Direct callers"),
        gap(),
        hint(
          impact?.graph.coverage === "partial"
            ? impact.graph.filesScanned + "/" + impact.changedFiles + " scanned · limited"
            : impact?.graph.filesScanned === 1
              ? "1 changed file scanned"
              : (impact?.graph.filesScanned || 0) + " changed files scanned",
        ),
      ]),
      ...trees.slice(0, expanded.has("graph") ? trees.length : 3).map((list) => {
        const e = list[0]
        return v.col({ gap: 5, w: "full", radius: 7, pad: 10, fill: "surface-1" }, [
          code(e.callerName === e.callerPath ? e.callerPath.split("/").at(-1) : e.callerName),
          fileLink(
            "caller-" + e.id,
            e.callerPath,
            e.callerStartLine,
            e.status === "updated" ? "Edited" : "",
          ),
          ...list.map((/** @type {any} */ edge, /** @type {number} */ i) =>
            v.row({ ...row, wrap: false }, [
              code(i === list.length - 1 ? "└──" : "├──", "text-weak"),
              code(edge.targetName, signatures.has(edge.targetID) ? "status-warning" : accent),
              gap(),
              hint(edge.references === 1 ? "1 call" : edge.references + " calls"),
            ]),
          ),
        ])
      }),
      trees.length > 3
        ? button(
            expanded.has("graph") ? "Show fewer" : "Show all " + trees.length + " callers",
            () => toggle("graph"),
            "expand-graph",
          )
        : null,
      !trees.length
        ? hint(
            impact?.graph.coverage === "unavailable"
              ? (impact.graph.reason ?? "Caller analysis unavailable.")
              : "No direct calls resolved in the scanned files.",
          )
        : null,
    ])
    /** @param {typeof groups[number]} g */
    function group(g) {
      const open = expanded.has(g.id)
      const limit = g.id === "sig" ? 2 : 3
      return v.col({ gap: 8, w: "full" }, [
        v.row(row, [
          head(g.name + " · " + g.items.length),
          gap(),
          g.items.length > limit
            ? button(open ? "Show fewer" : "Show all", () => toggle(g.id), "group-" + g.id)
            : null,
        ]),
        ...g.items.slice(0, open ? g.items.length : limit).map(declaration),
      ])
    }
    return v.col(shell, [
      toolbar,
      warning,
      notice ? hint(notice) : null,
      mode === "live"
        ? v.row(
            row,
            ["head", "staged", "unstaged", "untracked"].map((side) =>
              v.button({
                key: "slice-" + side,
                text: side === "head" ? "Committed" : side,
                variant: side === slice ? "outline" : "ghost",
                disabled: busy,
                onPress: () => {
                  slice = side
                  void load()
                },
              }),
            ),
          )
        : null,
      v.col({ gap: 6 }, [
        v.text(
          comparison.taskTitle.length === 120
            ? comparison.taskTitle.trim().replace(/\s+\S+$/, "") + "…"
            : comparison.taskTitle,
          { size: 16, weight: "medium", color: strong, wrap: true },
        ),
        code(
          (slice !== "head"
            ? slice + " · " + files.length + " files loaded"
            : (baseRevision || "").slice(0, 9) +
              "  →  " +
              (headRevision || "").slice(0, 9) +
              "   ·   " +
              comparison.changedCount +
              (comparison.changedCount === 1 ? " file" : " files")) +
            (impact?.state === "fallback"
              ? " · " + impact.analyzedFiles + "/" + impact.changedFiles + " analyzed"
              : ""),
          "text-base",
        ),
      ]),
      groups.length
        ? v.col({ gap: 8 }, [
            v.row(
              { ...row, wrap: false, gap: 3 },
              groups.map((g) =>
                v.box({ grow: g.items.length, minW: 3, h: 6, radius: 2, fill: g.color }),
              ),
            ),
            v.row(
              row,
              groups.map((g) =>
                v.row({ gap: 5, align: "center" }, [
                  v.box({ w: 6, h: 6, radius: 3, fill: g.color }),
                  hint(g.items.length + " " + g.name),
                ]),
              ),
            ),
          ])
        : null,
      impact?.nextCursor ? button("Load more declarations", () => more("semantic")) : null,
      line(),
      ...groups.filter((g) => g.id === "sig").map(group),
      symbols.length ? graph : hint("No declaration changes available in this selection."),
      ...groups.filter((g) => g.id !== "sig").map(group),
      line(),
      head("Changed files"),
      ...files.map((file) => fileLink("changed-" + file.path, file.path)),
      afterPath ? button("More files", () => more("files")) : null,
      line(),
      checked
        ? head("Findings · " + findings.length)
        : button("Run checks", () => more("findings")),
      ...findings.map((f) =>
        v.col({ gap: 3 }, [
          v.text(f.summary, body),
          hint(f.severity + " · " + f.provider + " · " + f.rule),
        ]),
      ),
      v.row(row, [
        button("Open session diff", () => openFile("")),
        gap(),
        v.button({
          text: busy ? "Working…" : "Mark reviewed",
          variant: "outline",
          disabled: busy || !!afterPath || !!impact?.nextCursor,
          onPress: markReviewed,
        }),
      ]),
    ])
  }
  Sessions.RoutedChanged.Connect(() => {
    if (!target) return
    const session = Sessions.Routed()
    if (!session || session.id !== target.id) {
      request++
      pendingPath = ""
      target = undefined
      comparison = undefined
      files = []
      changed.Fire()
    }
  })
  ctx.AddPanel({
    id: "review",
    title: "Changes",
    description: "",
    order: 1004,
    icon: "review",
    width: 510,
    mobile: { title: "Changes", kind: "drawer", order: 45, icon: "review" },
    render: (view, props) =>
      view.Memo("review", String(changed.Version()) + ":" + props.width, () =>
        render(ui, props.width),
      ),
  })
  ctx.AddCommand({ id: "review", title: "LAZERS: Changes", run: () => Layout.OpenPanel("review") })
  return openReview
}

module.exports = { registerReview }
