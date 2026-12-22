// @ts-check

/*
 * The host Store, Notifications and Toast services deliver project attention.
 * The project RPC owns the durable ledger and completion acknowledgements.
 */

const POLL_MS = 30_000
const MAX_SEEN = 2_000
/** @typedef {{after: number, through: number | null}} CompletionSweep */
/** @typedef {{key: string, sequence: number, sweep?: CompletionSweep}} CompletionCursor */
/** @typedef {{raised: string[], completionCursors: CompletionCursor[]}} AttentionState */
const EMPTY_STATE = /** @type {AttentionState} */ ({ raised: [], completionCursors: [] })

/** @param {string} path */
function normalizedPath(path) {
  return path.length > 1 ? path.replace(/\/+$/, "") : path
}

/** @param {any} session */
function candidateOf(session) {
  if (!session?.serverId || !session.directory || !session.id) return null
  return {
    server: String(session.serverId),
    // projectId deduplicates tabs opened from the same project, while the directory is the
    // fallback used by older hosts and by folders that are not registered as a project.
    project: String(session.projectId || normalizedPath(session.directory)),
    sessionID: String(session.id),
    location: { directory: String(session.directory) },
  }
}

/** @param {any[]} sessions @param {any} current */
function reviewAttentionCandidates(sessions, current) {
  const all = [...sessions]
  if (
    current &&
    !all.some((session) => session.id === current.id && session.serverId === current.serverId)
  )
    all.push(current)
  const byProject = new Map()
  for (const session of all) {
    const candidate = candidateOf(session)
    if (!candidate) continue
    const key = JSON.stringify([candidate.server, candidate.project])
    const previous = byProject.get(key)
    const binding = JSON.stringify([candidate.sessionID, candidate.location.directory])
    const previousBinding = previous
      ? JSON.stringify([previous.sessionID, previous.location.directory])
      : ""
    if (!previous || binding.localeCompare(previousBinding) < 0) byProject.set(key, candidate)
  }
  return [...byProject.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, candidate]) => candidate)
}

/** @param {any} action */
function noticeFor(action) {
  const title =
    action.kind === "mergeReady"
      ? `PR #${action.pullRequestNumber} ready to merge`
      : action.kind === "autoMergeCompleted"
        ? `PR #${action.pullRequestNumber} merged automatically`
        : action.kind === "humanReviewReady"
          ? `PR #${action.pullRequestNumber} ready for human review`
          : `PR #${action.pullRequestNumber} needs attention`
  const description =
    action.kind === "autoMergeCompleted"
      ? `${action.brief} Open the task to inspect the completed merge.`
      : `${action.brief} Open the task to inspect the current GitHub state.`
  return { title, description }
}

/** @param {any} candidate @param {any} other */
function candidateKey(candidate, other) {
  return (
    JSON.stringify([candidate.server, candidate.project]) ===
    JSON.stringify([other.server, other.project])
  )
}

/** @param {any} candidate @param {any} other */
function bindingEqual(candidate, other) {
  return (
    candidateKey(candidate, other) &&
    candidate.sessionID === other.sessionID &&
    candidate.location.directory === other.location.directory
  )
}

/** @param {any} candidate */
function projectKey(candidate) {
  return JSON.stringify([candidate.server, candidate.project])
}

/** @param {any} left @param {any} right */
function sameSweep(left, right) {
  return left.after === right.after && left.through === right.through
}

/**
 * @param {Pick<WindowContext["services"],"Notifications" | "Toast">} services
 * @param {any} action
 * @param {any} candidate
 * @param {AbortSignal} signal
 * @param {{ resolveSession(): Promise<string | null>, acknowledge(): Promise<boolean>, claimToast(): Promise<boolean> } | null} delivery
 * @param {boolean} alreadyNotified
 */
async function deliverNotice(
  { Notifications, Toast },
  action,
  candidate,
  signal,
  delivery,
  alreadyNotified,
) {
  const destination = delivery ? await delivery.resolveSession() : candidate.sessionID
  if (!destination) throw new Error("Merge completion has no available task owner")
  signal.throwIfAborted()
  const { title, description } = noticeFor(action)
  Notifications.Notify({
    id: "lazers-review-attention:" + action.id,
    title,
    body: description,
    variant: "default",
    server: candidate.server,
    sessionId: destination,
  })
  if (delivery) {
    signal.throwIfAborted()
    if (!(await delivery.acknowledge()) || alreadyNotified) return
    signal.throwIfAborted()
    if (!(await delivery.claimToast())) return
    signal.throwIfAborted()
  }
  Toast.Show({ title, description, persistent: true })
}

/**
 * Register the durable PR/review attention sweep for Native Rune.
 * @param {WindowContext} ctx
 */
function registerReviewAttention(ctx) {
  const { Notifications, Server, Sessions, Store, Toast } = ctx.services
  const saved = Store.Value("review-attention", EMPTY_STATE)
  /** @returns {AttentionState} */
  const readState = () => saved.Get() || EMPTY_STATE
  const readSeen = () => readState().raised || []
  /** @param {string[]} ids */
  const rememberSeen = (ids) => {
    const next = [...ids].slice(-MAX_SEEN)
    const current = readSeen()
    if (current.length === next.length && current.every((id, index) => id === next[index])) return
    saved.Set({ ...readState(), raised: next })
  }
  /** @param {string} key */
  const readCursor = (key) => (readState().completionCursors || []).find((row) => row.key === key)
  /** @param {string} key @param {CompletionSweep} previous @param {CompletionSweep} next */
  const writeSweep = (key, previous, next) => {
    const state = readState()
    const rows = state.completionCursors || []
    const current = rows.find((row) => row.key === key)
    const sequence = current?.sequence ?? 0
    const sweep = current?.sweep ?? { after: sequence, through: null }
    if (!sameSweep(sweep, previous)) return
    saved.Set({
      ...state,
      completionCursors: [...rows.filter((row) => row.key !== key), { key, sequence, sweep: next }],
    })
  }

  /** @param {any} candidate @param {string} method @param {any} input @param {number} timeout */
  async function rpc(candidate, method, input, timeout) {
    const result = await Server.RpcAsync("lz.projects", method, input, {
      server: candidate.server,
      directory: candidate.location.directory,
      timeout,
    })
    if (!result.ok || !result.json || !("output" in result.json))
      throw new Error(
        result.error || "OpenCode could not read project attention (" + result.status + ").",
      )
    return result.json.output
  }

  /** @param {any} candidate @param {any} action */
  async function completionDelivery(candidate, action) {
    const input = {
      sessionID: candidate.sessionID,
      id: action.id,
      projectDirectory: action.projectDirectory,
      taskID: action.taskID,
      targetID: action.targetID,
    }
    const timeout = 5
    const resolveSession = async () =>
      rpc(candidate, "completionAttentionSession", input, timeout).catch(() => null)
    const acknowledge = async () =>
      Boolean(
        await rpc(candidate, "acknowledgeCompletionAttention", input, timeout).catch(() => false),
      )
    const claimToast = async () =>
      Boolean(await rpc(candidate, "claimCompletionToast", input, timeout).catch(() => false))
    return { input, resolveSession, acknowledge, claimToast }
  }

  /** @param {any} candidate @param {AbortSignal} signal */
  async function query(candidate, signal) {
    const key = projectKey(candidate)
    const cursor = readCursor(key)
    const floor = cursor?.sequence ?? 0
    const sweep = cursor?.sweep ?? { after: floor, through: null }
    const input = {
      sessionID: candidate.sessionID,
      completionCursor: floor,
      completionSweep: sweep,
    }
    let view
    try {
      view = await rpc(candidate, "reviewAttention", input, 5)
    } catch {
      signal.throwIfAborted()
      // Mixed-version servers do not know completionSweep. Preserve ordinary review notifications
      // while retrying the same request without the new optional field.
      view = await rpc(
        candidate,
        "reviewAttention",
        {
          sessionID: candidate.sessionID,
          completionCursor: floor,
        },
        5,
      ).catch(() => null)
      if (!view) return []
    }
    if (!view?.ok) return []
    const completion = view.autoMergeCompletions
    if (!completion?.sweep) return view.actions || []
    signal.throwIfAborted()
    if (!sameSweep(sweep, completion.sweep)) writeSweep(key, sweep, completion.sweep)
    return [
      ...(view.actions || []),
      ...(completion.items || []).map(/** @param {any} item */ (item) => item.action),
    ]
  }

  let stopped = false
  let running = false
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const queued = new Set()
  /** @type {any[]} */
  let current = []
  const stopTimer = () => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }
  /** @param {any} candidate */
  const eligible = (candidate) => !stopped && current.some((item) => bindingEqual(item, candidate))
  /** @param {any[]} batch */
  async function poll(batch) {
    if (stopped || running || !batch.length) return
    running = true
    const signal = AbortSignal.timeout(25_000)
    try {
      for (const candidate of batch) {
        if (signal.aborted || !eligible(candidate)) return
        const actions = await query(candidate, signal).catch(() => [])
        for (const action of actions) {
          if (signal.aborted || !eligible(candidate)) return
          const useSeen = action.kind !== "autoMergeCompleted"
          if (useSeen && readSeen().includes(action.id)) continue
          try {
            const delivery = useSeen ? null : await completionDelivery(candidate, action)
            await deliverNotice(
              { Notifications, Toast },
              action,
              candidate,
              signal,
              delivery,
              readSeen().includes(action.id),
            )
          } catch {
            continue
          }
          if (useSeen) rememberSeen([...readSeen(), action.id])
        }
      }
    } finally {
      running = false
      if (queued.size > 0 && !stopped) {
        const next = current.filter((candidate) => queued.has(projectKey(candidate)))
        queued.clear()
        if (next.length > 0) void poll(next)
        else schedule()
      } else if (!stopped) schedule()
    }
  }
  function schedule() {
    if (stopped || running || timer !== undefined || !current.length) return
    timer = setTimeout(() => {
      timer = undefined
      void poll(current)
    }, POLL_MS)
  }
  /** @param {any[]} candidates */
  function observe(candidates) {
    if (stopped) return
    const previous = current
    current = candidates
    if (!current.length) {
      stopTimer()
      return
    }
    const added = current.filter(
      (candidate) => !previous.some((item) => candidateKey(item, candidate)),
    )
    if (added.length === 0) {
      if (!running) schedule()
      return
    }
    if (running) {
      for (const candidate of added) queued.add(projectKey(candidate))
      return
    }
    stopTimer()
    void poll(added)
  }
  const observeSessions = () =>
    observe(reviewAttentionCandidates(Sessions.Open(), Sessions.Routed()))

  Sessions.Changed.Connect(observeSessions)
  Sessions.RoutedChanged.Connect(observeSessions)
  observeSessions()
  return () => {
    stopped = true
    stopTimer()
    queued.clear()
    current = []
  }
}

module.exports = { registerReviewAttention, reviewAttentionCandidates, noticeFor, deliverNotice }
