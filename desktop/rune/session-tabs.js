// @ts-check
/* global task */

/*
 * Keep managed LAZERS sessions discoverable in Native Rune.  The OpenCode host
 * owns the session and form streams; this adapter only opens a managed session
 * and presents the first question notification.  The runtime's durable
 * QuestionAttention service remains responsible for delayed reminders.
 */

const MAX_CLAIMS = 2_000
const MAX_LOCATIONS = 128
const MAX_BINDING_PAGES = 10
const OPEN_CLAIM_TTL_MS = 15_000
/** @typedef {{opened: string[], questions: string[]}} ClaimState */
const EMPTY_STATE = /** @type {ClaimState} */ ({ opened: [], questions: [] })

/** @param {any} session */
function managed(session) {
  const metadata = session?.metadata
  return (
    session?.agent === "architect" ||
    metadata?.lazersContinuation === true ||
    typeof metadata?.lazersAttemptID === "string" ||
    typeof metadata?.lazersIntegrationReviewID === "string" ||
    typeof metadata?.lazersPlanningRun === "string" ||
    typeof metadata?.lazersGambitRun === "string"
  )
}

/** @param {string} server @param {string} sessionID */
function sessionKey(server, sessionID) {
  return JSON.stringify([server, sessionID])
}

/** @param {string} server @param {string} sessionID @param {string} formID */
function questionKey(server, sessionID, formID) {
  return JSON.stringify([server, sessionID, formID])
}

/** @param {any} event */
function eventPayload(event) {
  return event?.data || {}
}

/** @param {any} payload */
function eventSessionID(payload) {
  const session = payload?.session
  return String(payload?.sessionID || session?.sessionID || session?.id || "") || null
}

/** @param {any} payload */
function eventForm(payload) {
  const form = payload?.form || payload
  if (!form || typeof form !== "object") return null
  const id = form.id || form.formID
  const sessionID = form.sessionID
  if (typeof id !== "string" || typeof sessionID !== "string") return null
  return { ...form, id, sessionID }
}

/**
 * Register the native managed-session opener and immediate question notice.
 * @param {WindowContext} ctx
 */
function registerSessionTabs(ctx) {
  const { Notifications, Server, Sessions, Store, Tabs, Toast } = ctx.services
  const claims = Store.Value("session-tabs", EMPTY_STATE)
  const boundSessions = new Set()
  /** @returns {ClaimState} */
  const readClaims = () => claims.Get() || EMPTY_STATE

  /** @param {"opened" | "questions"} kind @param {string} key */
  function claim(kind, key) {
    const state = readClaims()
    const current = Array.isArray(state[kind]) ? state[kind] : []
    const now = Date.now()
    const active =
      kind === "opened"
        ? current.filter((item) => {
            const separator = item.lastIndexOf("::")
            return separator > 0 && now - Number(item.slice(separator + 2)) < OPEN_CLAIM_TTL_MS
          })
        : current
    if (
      (kind === "opened" && active.some((item) => item.slice(0, item.lastIndexOf("::")) === key)) ||
      (kind === "questions" && active.includes(key))
    )
      return false
    const value = kind === "opened" ? `${key}::${now}` : key
    claims.Set({ ...state, [kind]: [...active, value].slice(-MAX_CLAIMS) })
    return true
  }

  /** @param {"opened" | "questions"} kind @param {string} key */
  function release(kind, key) {
    const state = readClaims()
    const current = Array.isArray(state[kind]) ? state[kind] : []
    claims.Set({
      ...state,
      [kind]: current.filter((item) =>
        kind === "opened" ? item.slice(0, item.lastIndexOf("::")) !== key : item !== key,
      ),
    })
  }

  /** @param {string} server @param {string} id */
  function lookup(server, id) {
    return Sessions.Get(id, server)
  }

  /** @param {string} server @param {string} id */
  function alreadyOpen(server, id) {
    return Tabs.List().some((tab) => tab.server === server && tab.sessionId === id)
  }

  /** @param {string} server @param {string} id @param {string | undefined} directory */
  function open(server, id, directory) {
    if (alreadyOpen(server, id)) return
    const key = sessionKey(server, id)
    if (!claim("opened", key)) return
    try {
      const tabID = Tabs.Open({
        server,
        sessionId: id,
        ...(directory ? { directory } : {}),
        focus: false,
      })
      if (!tabID) release("opened", key)
    } catch (error) {
      release("opened", key)
      throw error
    }
  }

  /** @param {string} server @param {string} id @param {boolean} bound */
  function managedSession(server, id, bound) {
    const session = lookup(server, id)
    if (!session) return null
    return {
      session,
      managed: bound || boundSessions.has(sessionKey(server, id)) || managed(session),
    }
  }

  /** @param {string} server @param {string} id @param {boolean} bound */
  async function consider(server, id, bound = false) {
    const result = managedSession(server, id, bound)
    if (!result?.managed) return
    open(server, id, result.session.directory)
  }

  /** @param {string} server @param {any} form */
  async function considerForm(server, form) {
    if (form.metadata?.kind !== "question") return
    const result = managedSession(server, form.sessionID, false)
    if (!result?.managed) return
    await consider(server, form.sessionID, true)
    const key = questionKey(server, form.sessionID, form.id)
    if (!claim("questions", key)) return
    const title = "LAZERS is waiting for you"
    const description = `${result.session.title} has a question to answer.`
    try {
      Toast.Show({ title, description, persistent: true })
      Notifications.Notify({
        id: "lazers-question:" + key,
        title,
        body: description,
        variant: "default",
        server,
        sessionId: form.sessionID,
      })
    } catch (error) {
      release("questions", key)
      throw error
    }
  }

  /** @param {string} server @param {string} directory @param {Set<string>} bound */
  async function reconcileBindings(server, directory, bound) {
    /** @type {string | undefined} */
    let cursor
    for (let pageNumber = 0; pageNumber < MAX_BINDING_PAGES; pageNumber++) {
      const result = await Server.RpcAsync(
        "lz.session-bindings",
        "list",
        { ...(cursor ? { cursor } : {}), limit: 100 },
        { server, directory, timeout: 5 },
      )
      if (!result.ok || !result.json || !("output" in result.json)) return
      const output = result.json.output
      for (const item of output?.items || []) {
        if (typeof item?.sessionID !== "string") continue
        bound.add(sessionKey(server, item.sessionID))
        await consider(server, item.sessionID, true).catch(report)
      }
      if (typeof output?.nextCursor !== "string" || !output.nextCursor) return
      cursor = output.nextCursor
    }
  }

  /** @param {unknown} error */
  function report(error) {
    console.debug("Could not reconcile LAZERS session tabs", { error: String(error) })
  }

  let stopped = false
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let reconcileTimer
  let reconciling = false
  let reconcileAgain = false

  async function reconcile() {
    if (stopped || reconciling) {
      reconcileAgain = true
      return
    }
    reconciling = true
    reconcileAgain = false
    try {
      const sessions = Sessions.Open()
      const routed = Sessions.Routed()
      const all =
        routed &&
        !sessions.some((item) => item.id === routed.id && item.serverId === routed.serverId)
          ? [...sessions, routed]
          : sessions
      const locations = new Map()
      for (const session of all) {
        if (!session?.serverId || !session.directory) continue
        const key = sessionKey(session.serverId, session.directory)
        if (!locations.has(key) && locations.size < MAX_LOCATIONS)
          locations.set(key, { server: session.serverId, directory: session.directory })
      }
      boundSessions.clear()
      for (const location of locations.values()) {
        // Scope host reads to known open locations. Historical managed sessions
        // must not turn into tabs merely because they remain in server storage.
        Sessions.List({ server: location.server, directory: location.directory }).slice(0, 256)
        await reconcileBindings(location.server, location.directory, boundSessions).catch(report)
      }
    } finally {
      reconciling = false
      if (reconcileAgain && !stopped) scheduleReconcile()
    }
  }

  function scheduleReconcile() {
    if (stopped || reconcileTimer !== undefined) return
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined
      void reconcile().catch(report)
    }, 200)
  }

  /** @param {any} event */
  function onEvent(event) {
    if (stopped || !event?.serverId) return
    const payload = eventPayload(event)
    if (event.type === "session.created") {
      const session = payload?.session || payload
      const id = eventSessionID(payload)
      if (id && managed(session)) void consider(event.serverId, id).catch(report)
      return
    }
    if (event.type === "session.inbox.enqueued" || event.type === "session.execution.started") {
      const id = eventSessionID(payload)
      if (id) void consider(event.serverId, id).catch(report)
      return
    }
    if (event.type === "form.created") {
      const form = eventForm(payload)
      if (form) void considerForm(event.serverId, form).catch(report)
    }
  }

  const off = [
    Server.OnEvent("session.", { server: "*" }).Connect(onEvent),
    Server.OnEvent("form.", { server: "*" }).Connect(onEvent),
    Tabs.Changed.Connect(scheduleReconcile),
    Sessions.RoutedChanged.Connect(scheduleReconcile),
  ]
  scheduleReconcile()

  const dispose = () => {
    if (stopped) return
    stopped = true
    if (reconcileTimer !== undefined) clearTimeout(reconcileTimer)
    for (const connection of off) connection.Disconnect()
  }
  task.signal.addEventListener("abort", dispose, { once: true })
  return dispose
}

module.exports = { registerSessionTabs, managed, questionKey, sessionKey }
