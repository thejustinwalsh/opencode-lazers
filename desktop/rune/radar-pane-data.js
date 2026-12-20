// @ts-check

const { windows } = require("./radar-sources")

/**
 * The details pane's own reads (`src/radar/radar-streams.ts`, `history-list.tsx`), each a retained
 * stream opened while its pane shows and closed when the selection moves on.
 *
 * ```
 * worker pane ─ radar.attempt (window 1) ──┐
 *             ─ liveHistory tools (256) ───┼─► WorkerAttempt (stats, lane, concern, takeover)
 *             ─ liveHistory newest (1) ────┘
 * group pane  ─ radar.group (50) + the Monitor's workload row ─► GroupRead
 * Calls       ─ liveHistory tools before the live read's oldest call (33, slides with the list)
 * ```
 *
 * The tool lane reads one bounded window, as the canonical reader does where it cannot grow one:
 * a longer attempt keeps its newest calls and reports no file count.
 *
 * @param {ReturnType<typeof import("./radar-streams").createRadarStreamManager>} streams
 * @param {() => any} models canonical projections (`radar-models.js`)
 * @param {{ changed: () => void }} options
 */
function createRadarPaneData(streams, models, options) {
  /** @type {{key: string, sessionKey: string, attempt: any, ticks: any, newest: any} | undefined} */
  let worker
  /** @type {{key: string, group: string, tasks: any} | undefined} */
  let group
  /** @type {{key: string, request: any, moving: boolean} | undefined} */
  let older

  const changed = () => options.changed()
  /** @param {any} lease */
  const open = (lease) => void streams.read(lease, changed).then(changed, changed)

  /** @param {any} source @param {string} name @param {any} filter @param {number} window */
  const request = (source, name, filter, window) => ({
    scope: source.target,
    source: source.operatorTarget && name === "observability.liveHistory" ? "radar.history" : name,
    // Dashboard Radar uses an operator stream and is intentionally sessionless. The operator
    // target is sent on open; repeating the routed session scope here would hide other projects.
    filter: {
      ...(source.operatorTarget
        ? {}
        : { scope: { kind: source.kind, sessionID: source.target.id } }),
      ...filter,
    },
    ...(source.operatorTarget ? { operatorTarget: source.operatorTarget } : {}),
    window,
    order: "recent",
  })

  /**
   * The selected worker's attempt. `undefined` clears it.
   * @param {any} source the Monitor's open scope
   * @param {{key: string, sessionID: string, attemptID: string, ownerDirectory?: string} | undefined} target
   */
  function setWorker(source, target) {
    const key =
      source && target ? JSON.stringify([source.key, target.sessionID, target.attemptID]) : ""
    if ((worker?.key ?? "") === key) return
    if (worker)
      for (const lease of [worker.attempt, worker.ticks, worker.newest]) streams.close(lease)
    worker = undefined
    if (!source || !target) return
    const history = {
      attemptID: target.attemptID,
      sessionID: target.sessionID,
      ...(target.ownerDirectory ? { ownerDirectory: target.ownerDirectory } : {}),
    }
    worker = {
      key,
      sessionKey: target.key,
      attempt: request(
        source,
        "radar.attempt",
        {
          sessionID: target.sessionID,
          ...(target.ownerDirectory ? { ownerDirectory: target.ownerDirectory } : {}),
        },
        1,
      ),
      ticks: request(
        source,
        "observability.liveHistory",
        { ...history, toolsOnly: true },
        windows.lane,
      ),
      newest: request(source, "observability.liveHistory", history, 1),
    }
    open(worker.attempt)
    open(worker.ticks)
    open(worker.newest)
  }

  /** `{ sessionID, attempt }` once the three reads arrived; `attempt` is null without one. */
  function workerRead() {
    if (!worker) return undefined
    const attempt = streams.info(worker.attempt)
    const ticks = streams.info(worker.ticks)
    const newest = streams.info(worker.newest)
    if (!attempt?.loaded || !ticks?.loaded || !newest?.loaded) return undefined
    const row = attempt.rows[0]
    return {
      sessionID: worker.sessionKey,
      attempt: row
        ? workerAttemptOf(row, summaryOf(ticks.rows, newest.rows[0], ticks.after !== 0), models())
        : null,
    }
  }

  /**
   * The tasks behind one Map group. `undefined` clears it.
   * @param {any} source @param {string | undefined} name
   */
  function setGroup(source, name) {
    const key = source && name ? JSON.stringify([source.key, name]) : ""
    if ((group?.key ?? "") === key) return
    if (group) streams.close(group.tasks)
    group = undefined
    if (!source || !name) return
    group = {
      key,
      group: name,
      tasks: request(source, "radar.group", { group: name }, windows.groupRows * 2),
    }
    open(group.tasks)
  }

  /**
   * The group's tasks, newest first, and its total from the workload counts. A project whose list
   * is not indexed yet reads `indexing`, never an empty group or a zero.
   * @param {{queued: number, needsYou: number, failed: number} | undefined} workload
   */
  function groupRead(workload) {
    if (!group) return undefined
    const tasks = streams.info(group.tasks)
    if (!tasks?.loaded) return undefined
    if (!workload) return { group: group.group, read: { indexing: true } }
    return {
      group: group.group,
      read: {
        indexing: false,
        total:
          group.group === "needs-you"
            ? workload.needsYou
            : group.group === "failed"
              ? workload.failed
              : workload.queued,
        tasks: tasks.rows.map((/** @type {any} */ row) => ({
          taskID: String(row.task_id),
          reference: row.reference ?? null,
          title: String(row.title),
          projectDirectory: String(row.project_directory),
        })),
      },
    }
  }

  /**
   * The attempt's calls older than the live read's earliest. `undefined` clears it.
   * @param {any} source
   * @param {{attemptID: string, sessionID: string, beforeAt?: number, ownerDirectory?: string} | undefined} target
   */
  function setOlder(source, target) {
    const key = source && target ? JSON.stringify([source.key, target]) : ""
    if ((older?.key ?? "") === key) return
    if (older) streams.close(older.request)
    older = undefined
    if (!source || !target) return
    older = {
      key,
      moving: false,
      request: request(
        source,
        "observability.liveHistory",
        {
          attemptID: target.attemptID,
          sessionID: target.sessionID,
          ...(target.ownerDirectory ? { ownerDirectory: target.ownerDirectory } : {}),
          toolsOnly: true,
          ...(target.beforeAt !== undefined && Number.isFinite(target.beforeAt)
            ? { beforeAt: target.beforeAt }
            : {}),
        },
        windows.historyRows + 1 + 2 * windows.historySlop,
      ),
    }
    const lease = older
    void streams
      .read(lease.request, () => {
        lease.moving = false
        changed()
      })
      .then(changed, changed)
  }

  /** The older calls' window, its place in the whole list and the list's length once counted. */
  function olderRead() {
    if (!older) return undefined
    const info = streams.info(older.request)
    if (!info) return undefined
    const counted = typeof info.before === "number" && typeof info.after === "number"
    return {
      rows: info.rows,
      start: typeof info.before === "number" ? info.before : 0,
      total: counted ? Number(info.before) + info.rows.length + Number(info.after) : undefined,
      error: info.error,
    }
  }

  /**
   * Bring the window around the rows in view; one move at a time, each answered by a frame.
   * @param {number} first the first visible row of the whole list
   */
  function followOlder(first) {
    const read = olderRead()
    if (!older || !read || read.total === undefined || older.moving) return
    const size = windows.historyRows + 1 + 2 * windows.historySlop
    const want = Math.min(Math.max(0, first - windows.historySlop), Math.max(0, read.total - size))
    const delta = want - read.start
    if (Math.abs(delta) < windows.historySlop / 2) return
    older.moving = true
    void streams.slide(older.request, delta)
  }

  function close() {
    setWorker(undefined, undefined)
    setGroup(undefined, undefined)
    setOlder(undefined, undefined)
  }

  return {
    setWorker,
    worker: workerRead,
    setGroup,
    group: groupRead,
    setOlder,
    older: olderRead,
    followOlder,
    close,
  }
}

/** @param {readonly any[]} rows */
function editedFileCount(rows) {
  const files = new Set()
  for (const row of rows) {
    const targets = row.file_targets_json
    if (targets?.operation !== "edit" && targets?.operation !== "patch") continue
    if (Array.isArray(targets.paths))
      for (const path of targets.paths) if (typeof path === "string" && path) files.add(path)
  }
  return files.size
}

/**
 * A tool call's display row as the summary reads it: time, status, edited files.
 * @param {readonly any[]} ticks @param {any} newest @param {boolean} truncated
 */
function summaryOf(ticks, newest, truncated) {
  const ordered = ticks.toSorted((a, b) => Number(a.seq) - Number(b.seq))
  const files = truncated ? 0 : editedFileCount(ordered)
  const last = newest ? Number(newest.at) : undefined
  return {
    ...(last !== undefined && Number.isFinite(last) ? { lastActivityAt: last } : {}),
    ticks: ordered.map((row) => ({
      at: Number(row.at),
      ...(row.status === "failed" ? { failed: true } : {}),
    })),
    ...(files ? { files } : {}),
  }
}

const CONCERN_ACTIONS = new Set(["assess", "acknowledge", "steer", "takeover", "cancel"])

/**
 * The stored concern: its line, with the rule's recommended action and reason when recorded.
 * @param {any} value @param {unknown} action @param {unknown} because
 */
function concernOf(value, action, because) {
  if (typeof value?.line !== "string" || !value.line) return undefined
  return {
    line: value.line,
    ...(typeof action === "string" && CONCERN_ACTIONS.has(action) ? { action } : {}),
    ...(typeof because === "string" && because ? { because } : {}),
  }
}

/**
 * What the worker pane shows of the selected session's attempt (`WorkerAttempt`).
 * @param {any} row a `radar.attempt` row @param {any} summary @param {any} m
 */
function workerAttemptOf(row, summary, m) {
  const model = m.AttemptModel.safeParse(row.model)
  const concern = concernOf(row.concern, row.concern_action, row.concern_because)
  return {
    id: String(row.id),
    number: Number(row.number),
    state: String(row.state),
    startedAt: Number(row.started_at),
    toolCount: Number(row.tool_count),
    ...(model.success ? { model: model.data } : {}),
    summary,
    ...(row.node_state
      ? {
          task: {
            state: String(row.node_state),
            reason: row.node_reason ?? null,
            planState: String(row.plan_state),
            planReason: row.plan_reason ?? null,
          },
        }
      : {}),
    ...(concern ? { concern } : {}),
    ...(row.takeover ? { takeover: true } : {}),
  }
}

module.exports = { createRadarPaneData, summaryOf, workerAttemptOf }
