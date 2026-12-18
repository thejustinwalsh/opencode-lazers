// @ts-check
/* global task */

/** Native entry for the existing agent-assisted MCP setup experience. @param {WindowContext} ctx */
function registerSetupNotice(ctx) {
  const { Server, Sessions, Tabs, Toast } = ctx.services
  const raised = new Set()
  let routeKey = ""
  let generation = 0

  /** @param {Session} session @param {string} method @param {object} input */
  async function rpc(session, method, input) {
    const result = await Server.RpcAsync("lz.projects", method, input, {
      server: session.serverId,
      directory: session.directory,
      timeout: 12,
    })
    if (!result.ok || !result.json || !("output" in result.json))
      throw new Error(result.error || "OpenCode could not read project setup")
    return result.json.output
  }

  /** @param {Session} session @param {boolean} [skillsOnly] */
  async function start(session, skillsOnly = false) {
    try {
      if (!Server.CanWrite()) throw new Error("This server connection is read-only.")
      const outcome = await rpc(session, "startSetup", { sessionID: session.id, skillsOnly })
      if (!outcome.ok) throw new Error(outcome.message)
      if (!task.signal.aborted)
        Tabs.Open({ server: session.serverId, sessionId: outcome.sessionID })
    } catch (error) {
      if (!task.signal.aborted) Toast.Error("Could not start setup", String(error))
    }
  }

  /** @param {Session | null | undefined} session */
  async function observe(session) {
    const key = session ? `${session.serverId}\n${session.directory}` : ""
    if (key === routeKey) return
    routeKey = key
    const request = ++generation
    if (!session) return
    try {
      const status = await rpc(session, "setupStatus", { sessionID: session.id })
      if (task.signal.aborted || request !== generation || !status.ok || status.dismissed) return
      const mark = `${session.serverId}\n${status.key}\n${status.state}`
      if (raised.has(mark)) return
      if (status.state === "active" && status.skillReviewDue) {
        raised.add(mark)
        Toast.Show({
          title: `Review installed skills for ${status.code}`,
          description: "Update which skills workers receive for each part of this repository.",
          actions: [{ label: "Review skills", run: () => start(session, true) }],
        })
      } else if (status.state === "none") {
        raised.add(mark)
        const toast = Toast.Show({
          title: `Set up LAZERS for ${status.code}`,
          description: "Until then LAZERS uses the commands your Architect writes.",
          persistent: true,
          actions: [
            { label: "Set up", run: () => start(session) },
            {
              label: "Dismiss",
              run: async () => {
                try {
                  const outcome = await rpc(session, "dismissSetup", { key: status.key })
                  if (!outcome.ok) throw new Error(outcome.message)
                  toast.Dismiss()
                } catch (error) {
                  Toast.Error("Could not dismiss setup", String(error))
                }
              },
            },
          ],
        })
      }
    } catch {
      // Reconnection or a different project route will retry without a poll loop.
      if (request === generation) routeKey = ""
    }
  }

  ctx.AddCommand({
    id: "project.setup",
    title: "Set up LAZERS for this project",
    enabled: () => Boolean(Sessions.Routed()),
    run: () => {
      const session = Sessions.Routed()
      if (session) return start(session)
    },
  })
  ctx.AddCommand({
    id: "project.update-skills",
    title: "Update project skill assignments",
    enabled: () => Boolean(Sessions.Routed()),
    run: () => {
      const session = Sessions.Routed()
      if (session) return start(session, true)
    },
  })
  Sessions.RoutedChanged.Connect(observe)
  task.defer(() => observe(Sessions.Routed()))
}

module.exports = { registerSetupNotice }
