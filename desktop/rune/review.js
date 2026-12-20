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
  const { Diff, Layout, Menu, Server, Sessions, Tabs } = ctx.services
  const changed = ctx.CreateSignal()
  const commentEditor = ctx.CreateEditor()
  const startLineEditor = ctx.CreateEditor("1")
  const endLineEditor = ctx.CreateEditor("1")
  /** @type {{id:string,serverId:string,directory:string}|undefined} */
  let target
  /** @type {any} */
  let comparison
  /** @type {any[]} */
  let files = []
  /** @type {any[]} */
  let findings = []
  /** @type {any} */
  let selectedFile
  /** @type {any} */
  let source
  let sourceText = ""
  let sourceRange = ""
  /** @type {Record<string, any>} */
  let sourceBySide = {}
  /** @type {Record<string, number>} */
  let lineCountBySide = {}
  let selectedSide = "head"
  /** @type {any} */
  let diffDocument
  let taskID = ""
  /** A Radar file handoff to select after the comparison is populated. */
  let requestedFile = ""
  let requestedAttemptID = ""
  let requestedFileError = ""
  let mode = "task"
  let busy = false
  let error = ""
  let notice = ""
  let request = 0
  let sourceRequest = 0
  /** @type {any[]} */
  let integrations = []
  let filesTruncated = false
  /** @type {Map<string, string>} */
  let fileCursors = new Map()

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
    mode = open.request?.mode ?? "task"
    requestedFile = open.request?.file ? String(open.request.file) : ""
    requestedAttemptID = open.request?.attemptID ?? ""
    requestedFileError = ""
    selectedFile = undefined
    source = undefined
    sourceBySide = {}
    lineCountBySide = {}
    selectedSide = "head"
    sourceRequest++
    fileCursors = new Map()
    sourceText = ""
    error = ""
    notice = ""
    Layout.OpenPanel("review", { sessionId: target.id })
    void load()
  }

  /** @param {string} method @param {object} input */
  async function rpc(method, input) {
    if (!target) throw new Error("Review has no project session")
    const result = await Server.RpcAsync("lazers.codeReview", method, input, {
      server: target.serverId,
      directory: target.directory,
      timeout: 30,
    })
    if (!result.ok || !result.json || !("output" in result.json))
      throw new Error(result.error || "OpenCode could not load the review (" + result.status + ").")
    return result.json.output
  }

  /** @param {any} nextComparison */
  async function populateComparison(nextComparison) {
    if (!target) throw new Error("Review has no project session")
    const reviewTarget = target
    comparison = nextComparison
    const sideResults = await Promise.all(
      (comparison.sides ?? []).map((/** @type {string} */ side) =>
        rpc("files", {
          sessionID: reviewTarget.id,
          comparisonID: comparison.identity.comparisonID,
          side,
          changedOnly: true,
          limit: 100,
        }),
      ),
    )
    if (target !== reviewTarget || task.signal.aborted) return
    fileCursors = new Map(
      sideResults
        .filter((result) => result.truncated && result.nextPath)
        .map((result) => [result.side, result.nextPath]),
    )
    filesTruncated = fileCursors.size > 0
    const exactSideResults = requestedFile
      ? await Promise.all(
          (comparison.sides ?? []).map((/** @type {string} */ side) =>
            rpc("files", {
              sessionID: reviewTarget.id,
              comparisonID: comparison.identity.comparisonID,
              side,
              changedOnly: true,
              path: requestedFile,
              limit: 1,
            }),
          ),
        )
      : []
    if (target !== reviewTarget || task.signal.aborted) return
    const allSideResults = [...sideResults, ...exactSideResults]
    const rowsBySide = new Map()
    for (const result of allSideResults)
      rowsBySide.set(result.side, [...(rowsBySide.get(result.side) ?? []), ...(result.files ?? [])])
    const primarySide = rowsBySide.has("head") ? "head" : comparison.sides?.[0]
    /** @type {any[]} */
    const primaryRows = primarySide
      ? [
          ...new Map(
            (rowsBySide.get(primarySide) ?? []).map((/** @type {any} */ row) => [row.path, row]),
          ).values(),
        ]
      : []
    const byPath = new Map()
    for (const result of sideResults)
      for (const file of /** @type {any[]} */ (result.files ?? [])) {
        const current = byPath.get(file.path) ?? { ...file }
        if (file.side === "base") {
          current.baseObjectID = file.objectID
          current.baseSide = file.side
        } else {
          current.headObjectID = file.objectID
          current.headSide = file.side
        }
        byPath.set(file.path, current)
      }
    const requestedRow = requestedFile
      ? allSideResults
          .flatMap((result) => result.files ?? [])
          .find((/** @type {any} */ file) => file.path === requestedFile)
      : undefined
    const visibleRows =
      requestedRow && !primaryRows.some((file) => file.path === requestedFile)
        ? [...primaryRows, requestedRow]
        : primaryRows
    files = visibleRows.map((/** @type {any} */ file) => byPath.get(file.path) ?? file)
    findings =
      (
        await rpc("findings", {
          sessionID: reviewTarget.id,
          comparisonID: comparison.identity.comparisonID,
          limit: 100,
        })
      ).findings ?? []
    if (target !== reviewTarget || task.signal.aborted) return
    selectedFile = requestedFile
      ? files.find((/** @type {any} */ file) => file.path === requestedFile)
      : files[0]
    requestedFileError =
      requestedFile && !selectedFile
        ? `Requested file “${requestedFile}” is not in this comparison.`
        : ""
    source = undefined
    diffDocument = undefined
    if (selectedFile) await loadSource(selectedFile)
  }

  async function loadMoreFiles() {
    if (!target || !comparison || !fileCursors.size || busy) return
    const reviewTarget = target
    const primarySide = comparison.sides?.includes("head") ? "head" : comparison.sides?.[0]
    if (!primarySide) return
    busy = true
    changed.Fire()
    try {
      const results = await Promise.all(
        [...fileCursors].map(([side, afterPath]) =>
          rpc("files", {
            sessionID: reviewTarget.id,
            comparisonID: comparison.identity.comparisonID,
            side,
            changedOnly: true,
            afterPath,
            limit: 100,
          }),
        ),
      )
      if (target !== reviewTarget || task.signal.aborted) return
      const byPath = new Map(files.map((file) => [file.path, file]))
      const addedPrimaryPaths = []
      for (const result of results) {
        for (const file of result.files ?? []) {
          const current = byPath.get(file.path) ?? { ...file }
          if (file.side === "base") {
            current.baseObjectID = file.objectID
            current.baseSide = file.side
          } else {
            current.headObjectID = file.objectID
            current.headSide = file.side
          }
          if (!byPath.has(file.path) && result.side === primarySide)
            addedPrimaryPaths.push(file.path)
          byPath.set(file.path, current)
        }
        if (result.truncated && result.nextPath) fileCursors.set(result.side, result.nextPath)
        else fileCursors.delete(result.side)
      }
      files = files.concat(addedPrimaryPaths.map((path) => byPath.get(path)))
      filesTruncated = fileCursors.size > 0
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      busy = false
      changed.Fire()
    }
  }

  async function load() {
    if (!target || !taskID || busy) return
    const reviewTarget = target
    const token = ++request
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
        const planID = artifacts.at(-1)?.planID ?? revisions.at(-1)?.planID
        if (!planID) throw new Error("This task has no plan comparison available.")
        input.planID = planID
      }
      if ((mode === "attempt" && !input.attemptID) || (mode === "since" && !artifacts.length))
        throw new Error("This task has no attempt with recorded work yet.")
      await populateComparison(await rpc("resolve", input))
      const integrationsResult = await Server.RpcAsync(
        "lazers.codeReviewIntegrations",
        "list",
        { sessionID: reviewTarget.id, taskID, limit: 50 },
        { server: reviewTarget.serverId, directory: reviewTarget.directory, timeout: 30 },
      )
      integrations =
        integrationsResult.ok && integrationsResult.json && "output" in integrationsResult.json
          ? (integrationsResult.json.output.integrations ?? [])
          : []
    } catch (cause) {
      if (token === request && !task.signal.aborted)
        error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      if (token === request && !task.signal.aborted) {
        busy = false
        changed.Fire()
      }
    }
  }

  /** @param {any} file */
  async function loadSource(file) {
    if (!target || !comparison || !file) return
    const reviewTarget = target
    const token = ++sourceRequest
    selectedSide = file.headSide ?? file.baseSide ?? file.side ?? "head"
    sourceBySide = {}
    lineCountBySide = {}
    startLineEditor.SetText("1")
    endLineEditor.SetText("1")
    const identity = comparison.identity
    /** @param {string} side @param {string|null|undefined} revision */
    async function readSide(side, revision) {
      if (!revision) return ""
      const pinned = {
        version: 1,
        projectID: identity.projectID,
        taskID: identity.taskID,
        planID: identity.planID,
        attemptID: identity.attemptID,
        comparisonID: identity.comparisonID,
        mode: identity.mode,
        side,
        path: file.path,
        revision,
      }
      if (side === selectedSide || !source) source = pinned
      sourceBySide[side] = pinned
      const shape = await rpc("shape", { sessionID: reviewTarget.id, source: pinned })
      if (!shape.lineCount || shape.kind === "binary") return ""
      const lineCount = Math.max(1, Math.min(shape.lineCount, 500))
      lineCountBySide[side] = lineCount
      return (
        await rpc("source", {
          sessionID: reviewTarget.id,
          source: pinned,
          startLine: 1,
          endLine: lineCount,
        })
      ).text
    }
    try {
      const before = await readSide(file.baseSide ?? "base", file.baseObjectID ?? null)
      const after = await readSide(
        file.headSide ?? file.side ?? "head",
        file.headObjectID ?? (file.side !== "base" ? file.objectID : null) ?? null,
      )
      sourceText = after || before
      sourceRange = "Native diff"
      diffDocument = Diff.FromFiles([
        {
          path: file.path,
          ...(before ? { before } : {}),
          ...(after ? { after } : {}),
          status:
            file.status === "added" ? "added" : file.status === "deleted" ? "deleted" : "modified",
        },
      ])
    } catch (cause) {
      if (target !== reviewTarget || token !== sourceRequest || task.signal.aborted) return
      sourceText = ""
      diffDocument = undefined
      sourceRange = String(cause instanceof Error ? cause.message : cause)
    }
    if (target !== reviewTarget || token !== sourceRequest || task.signal.aborted) return
    changed.Fire()
  }

  /** @param {any} file */
  function selectFile(file) {
    selectedFile = file
    void loadSource(file)
  }

  async function chooseMode() {
    const picked = await Menu.OpenAsync({
      anchorKey: "review-mode",
      label: "Review comparison",
      items: ["task", "attempt", "since", "plan"].map((value) => ({
        id: value,
        title: value[0].toUpperCase() + value.slice(1),
        checked: value === mode,
      })),
    })
    if (picked && picked !== mode) {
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
    busy = true
    error = ""
    changed.Fire()
    try {
      const result = await Server.RpcAsync(
        "lazers.codeReviewIntegrations",
        "resolve",
        { sessionID: reviewTarget.id, taskID, integrationID: picked },
        { server: reviewTarget.serverId, directory: reviewTarget.directory, timeout: 30 },
      )
      if (!result.ok || !result.json || !("output" in result.json))
        throw new Error(result.error || "Integrated comparison is unavailable")
      if (target !== reviewTarget || task.signal.aborted) return
      if (!result.json.output?.comparison)
        throw new Error("Integrated comparison returned no pinned comparison")
      mode = "task"
      await populateComparison(result.json.output.comparison)
      notice = "Showing the pinned integrated comparison."
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      busy = false
      changed.Fire()
    }
  }

  async function markReviewed() {
    if (!target || !comparison || busy || filesTruncated) return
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
      error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      busy = false
      changed.Fire()
    }
  }

  async function addComment() {
    if (!target || !selectedFile || busy) return
    const reviewTarget = target
    const pinned = sourceBySide[selectedSide]
    if (!pinned) {
      error = "The selected source side is unavailable."
      changed.Fire()
      return
    }
    const comment = commentEditor.Text().trim()
    if (!comment) {
      error = "Enter a comment before posting it."
      changed.Fire()
      return
    }
    const startLine = Number(startLineEditor.Text().trim())
    const endLine = Number(endLineEditor.Text().trim())
    const maxLine = lineCountBySide[selectedSide] ?? 0
    if (
      !Number.isInteger(startLine) ||
      !Number.isInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      endLine > maxLine
    ) {
      error = "Enter a valid line range within the pinned source window."
      changed.Fire()
      return
    }
    busy = true
    error = ""
    changed.Fire()
    try {
      const result = await Server.RpcAsync(
        "lazers.codeReviewDiscussions",
        "createThread",
        {
          sessionID: reviewTarget.id,
          source: pinned,
          range: {
            startLine,
            endLine,
            startCol: 0,
            endCol: endLine === startLine ? 1 : 0,
          },
          comment,
          requestID: crypto.randomUUID(),
        },
        { server: reviewTarget.serverId, directory: reviewTarget.directory, timeout: 30 },
      )
      if (target !== reviewTarget) return
      if (!result.ok || !result.json || !("output" in result.json))
        throw new Error(result.error || "The review comment could not be saved.")
      if (!result.json.output || typeof result.json.output !== "object")
        throw new Error("The review comment acknowledgement was invalid.")
      commentEditor.SetText("")
      notice = "Comment added to lines " + startLine + "–" + endLine + " of the pinned source."
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause)
    } finally {
      busy = false
      changed.Fire()
    }
  }

  function chooseCommentSide() {
    if (!selectedFile) return
    const available = ["base", "head", "staged", "unstaged", "untracked"].filter(
      (side) => sourceBySide[side],
    )
    const next = available[(available.indexOf(selectedSide) + 1) % available.length]
    if (!sourceBySide[next]) return
    selectedSide = next
    source = sourceBySide[next]
    changed.Fire()
  }

  /** @param {any} view */
  function renderFileList(view) {
    if (!files.length) return [view.text("No changed files in this comparison.", muted)]
    return files.map((/** @type {any} file */ file) =>
      view.row(
        {
          key: "review-file:" + file.path,
          role: "button",
          focusable: true,
          cursor: "pointer",
          h: metrics.fileToggleHeight,
          px: 8,
          gap: 8,
          align: "center",
          fill: selectedFile?.path === file.path ? "surface-selected" : undefined,
          hover: "surface-hover",
          onPress: () => selectFile(file),
        },
        [
          view.text(file.status === "added" ? "+" : file.status === "deleted" ? "−" : "•", {
            size: 13,
            color:
              file.status === "added"
                ? "status-success"
                : file.status === "deleted"
                  ? "status-danger"
                  : "text-weak",
            w: 12,
          }),
          view.text(file.path, {
            size: metrics.fileToggle,
            mono: true,
            grow: 1,
            shrink: true,
            noWrap: true,
          }),
        ],
      ),
    )
  }

  /** @param {typeof import("@opencode/ui")} view @param {number} width */
  function render(view, width) {
    const narrow = width < 600
    return view.col({ key: "review", w: "full", h: "full", minH: 0, minW: 0, fill: "bg-base" }, [
      view.row({ ...row, px: 16, py: 10, minH: metrics.titleHeight + 28, wrap: true }, [
        view.col({ grow: 1, minW: 0, gap: 2 }, [
          view.text(comparison?.taskReference || "Code review", {
            size: 14,
            weight: "semibold",
            shrink: true,
            noWrap: true,
          }),
          view.text(
            comparison?.taskTitle || (taskID ? "Loading comparison…" : "Open review from a task"),
            muted,
          ),
        ]),
        view.button({
          text: mode[0].toUpperCase() + mode.slice(1),
          variant: "ghost",
          disabled: busy || !taskID,
          onPress: chooseMode,
        }),
        integrations.length
          ? view.button({
              text: "Integrated",
              variant: "ghost",
              disabled: busy,
              onPress: chooseIntegration,
            })
          : null,
        view.button({
          text: busy
            ? "Working…"
            : filesTruncated
              ? "Load all files to mark reviewed"
              : "Mark reviewed",
          variant: "outline",
          disabled: busy || !comparison?.available || filesTruncated,
          onPress: markReviewed,
        }),
      ]),
      error
        ? view.col({ key: "review-error", gap: 5, px: 16, py: 10, fill: "status-danger-bg" }, [
            view.text(error, { ...body, color: "status-danger" }),
            view.button({ text: "Retry", variant: "outline", onPress: () => void load() }),
          ])
        : null,
      notice ? view.text(notice, { ...muted, color: "status-success", px: 16 }) : null,
      comparison
        ? view.text(
            comparison.fileCount +
              " files · " +
              comparison.changedCount +
              " changed · " +
              (comparison.available ? "available" : comparison.unavailableReason),
            muted,
            { px: 16 },
          )
        : null,
      comparison
        ? view.text(
            "Pinned " +
              comparison.identity.mode +
              " · base " +
              (comparison.identity.baseRevision?.slice(0, 12) ?? "none") +
              " · head " +
              (comparison.identity.headRevision?.slice(0, 12) ?? "none"),
            { ...muted, px: 16, mono: true },
          )
        : null,
      view.splitPane(
        {
          key: "review-files-source",
          dir: narrow ? "vertical" : "horizontal",
          w: "full",
          grow: 1,
          minH: 0,
          minW: 0,
          size: narrow ? 85 : 250,
          minSize: narrow ? 60 : 180,
          maxSize: narrow ? 180 : 420,
        },
        [
          view.col(
            {
              key: "review-files",
              w: "full",
              h: "full",
              minH: 0,
              minW: 0,
              scrollY: true,
              px: 8,
              py: 8,
              gap: 2,
            },
            [
              view.text("Changed files", { size: 12, color: "text-weak", px: 8 }),
              ...renderFileList(view),
              filesTruncated
                ? view.button({
                    text: "Load more changed files",
                    variant: "ghost",
                    disabled: busy,
                    onPress: loadMoreFiles,
                  })
                : null,
            ],
          ),
          view.col(
            {
              key: "review-source",
              w: "full",
              h: "full",
              minH: 0,
              minW: 0,
              scrollY: true,
              gap: 8,
              px: 16,
              py: 12,
            },
            [
              selectedFile
                ? view.text(selectedFile.path + (sourceRange ? " · " + sourceRange : ""), {
                    size: 12,
                    mono: true,
                    color: "text-weak",
                    wrap: true,
                  })
                : view.text(
                    requestedFileError || "Select a changed file",
                    requestedFileError ? { ...muted, color: "status-danger" } : muted,
                  ),
              diffDocument
                ? view.diffView({
                    key: "review-native-diff",
                    diff: diffDocument,
                    mode: narrow ? "unified" : "split",
                    file: selectedFile?.path,
                    w: "full",
                    grow: 1,
                    h: "full",
                  })
                : sourceText
                  ? view.code({ content: sourceText, language: "text", w: "full", wrap: false })
                  : view.text(sourceRange, muted),
              view.row({ ...row, align: "end", wrap: narrow }, [
                view.button({
                  text: "Side: " + selectedSide,
                  variant: "ghost",
                  disabled: busy || !source,
                  onPress: chooseCommentSide,
                }),
                view.field({
                  key: "review-start-line",
                  label: "Start line",
                  editor: startLineEditor,
                  w: 86,
                  disabled: busy || !source,
                }),
                view.field({
                  key: "review-end-line",
                  label: "End line",
                  editor: endLineEditor,
                  w: 86,
                  disabled: busy || !source,
                }),
                view.field({
                  key: "review-comment",
                  label: "Comment on selected lines",
                  editor: commentEditor,
                  placeholder: "Leave a review comment",
                  grow: 1,
                  minW: narrow ? 140 : 0,
                  disabled: busy || !source,
                }),
                view.button({
                  text: "Comment",
                  variant: "outline",
                  disabled: busy || !source,
                  onPress: addComment,
                }),
              ]),
              view.col({ key: "review-findings", gap: 6, w: "full" }, [
                view.text("Findings", { size: 12, weight: "semibold" }),
                ...(findings.length
                  ? findings
                      .slice(0, 100)
                      .map((finding) =>
                        view.col(
                          { key: finding.id, gap: 3, px: 8, py: 6, radius: 4, fill: "surface-1" },
                          [
                            view.text(finding.severity + " · " + finding.summary, body),
                            view.text(finding.rule + " · " + finding.provider, muted),
                          ],
                        ),
                      )
                  : [view.text("No recorded findings for this comparison.", muted)]),
              ]),
            ],
          ),
        ],
      ),
    ])
  }

  Sessions.RoutedChanged.Connect(() => {
    if (!target) return
    const session = Sessions.Routed()
    if (!session || session.id !== target.id) {
      request++
      target = undefined
      comparison = undefined
      files = []
      changed.Fire()
    }
  })
  ctx.AddPanel({
    id: "review",
    title: "Changes",
    description: "Review a task comparison and its recorded findings.",
    icon: "review",
    width: 760,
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
