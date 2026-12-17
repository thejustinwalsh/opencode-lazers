// @ts-check
/* global task */

const ui = require("@opencode/ui")

/** @typedef {{id: string, server: string, directory: string}} TaskSession */
/** @typedef {import("../../src/tasks/contract").NativeTrajectoryPage} Page */
/** @typedef {Extract<import("../../src/tasks/contract").TaskDetail, {status: "found"}>} FoundTask */

/** @param {WindowContext} ctx @param {(scope: TaskSession, method: string, input: object) => Promise<any>} rpc */
function registerTaskTrajectory(ctx, rpc) {
  const { Layout, Tabs, I18n, Sessions } = ctx.services
  const changed = ctx.CreateSignal()
  /** @type {{scope: TaskSession, detail: FoundTask} | undefined} */
  let selected
  /** @type {Page | undefined} */
  let page
  /** @type {string[]} */
  let cursors = []
  let busy = false
  let error = ""
  let request = 0

  /** @param {string[]} windows */
  async function read(windows) {
    const target = selected
    if (!target) return
    const revision = ++request
    const cursor = windows.at(-1)
    busy = true
    error = ""
    changed.Fire()
    try {
      const data = await rpc(target.scope, "nativeTrajectory", {
        taskID: target.detail.task.id,
        sessionID: target.scope.id,
        ...(cursor ? { cursor } : {}),
      })
      if (revision === request && !task.signal.aborted) {
        page = data
        cursors = windows
      }
    } catch (cause) {
      if (revision === request && !task.signal.aborted)
        error = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (revision === request && !task.signal.aborted) {
        busy = false
        changed.Fire()
      }
    }
  }

  ctx.AddPanel({
    id: "trajectory",
    title: "Trajectory",
    icon: "activity",
    launcher: false,
    enabled: (sessionID) => {
      changed.Version()
      return selected?.scope.id === sessionID
    },
    mobile: { title: "Trajectory", kind: "drawer", order: 11, icon: "activity" },
    onClose: (props) => {
      if (selected?.scope.id !== props.sessionId) return
      request++
      busy = false
    },
    render: (view, props) =>
      view.Memo("task-trajectory:" + props.sessionId, changed.Version(), () => {
        const target = selected
        if (
          !target ||
          target.scope.id !== props.sessionId ||
          target.scope.server !== Sessions.Routed()?.serverId
        )
          return null
        return ui.col({ w: "full", h: "full", minH: 0, minW: 0, gap: 8, px: 16, py: 12 }, [
          ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.text("Trajectory", { size: 13, weight: "semibold" }),
            ui.text(target.detail.reference, { size: 12, mono: true, color: "text-weak", grow: 1 }),
            ui.button({
              text: "Back to Tasks",
              size: "small",
              variant: "ghost",
              onPress: () => Layout.OpenPanel("tasks", { sessionId: target.scope.id }),
            }),
          ]),
          ui.text(target.detail.task.proposal.objective, {
            size: 16,
            weight: "semibold",
            wrap: true,
            shrink: true,
          }),
          page ? ui.text(page.total + " recorded events", { size: 12, color: "text-weak" }) : null,
          error ? ui.text(error, { size: 13, wrap: true, color: "status-danger" }) : null,
          error
            ? ui.button({ text: "Retry", variant: "ghost", onPress: () => read(cursors) })
            : null,
          busy && !page ? ui.loader({}) : null,
          ui.col(
            { key: "trajectory-events", w: "full", grow: 1, minH: 0, scrollY: true, gap: 4 },
            (page?.rows ?? []).map((row) =>
              ui.row({ key: row.id, w: "full", minW: 0, py: 4, gap: 8, align: "center" }, [
                ui.text(row.at === null ? "" : I18n.Date(row.at, "time"), {
                  w: 76,
                  size: 11.5,
                  mono: true,
                  color: "text-weak",
                }),
                ui.col({ grow: 1, minW: 0, gap: 2 }, [
                  ui.text((row.tool || row.event || row.kind).replaceAll("_", " "), {
                    size: 13,
                    wrap: true,
                    shrink: true,
                  }),
                  ui.text([row.kind, row.status].filter(Boolean).join(" · "), {
                    size: 11.5,
                    color: "text-weak",
                    wrap: true,
                  }),
                ]),
                row.sessionID
                  ? ui.iconButton({
                      icon: "arrow-up-right",
                      label: "Open event session",
                      size: "small",
                      onPress: () => {
                        if (row.sessionID)
                          Tabs.Open({ server: target.scope.server, sessionId: row.sessionID })
                      },
                    })
                  : null,
              ]),
            ),
          ),
          page && (cursors.length || page.next)
            ? ui.row({ gap: 8 }, [
                ui.button({
                  text: "Previous",
                  variant: "ghost",
                  disabled: busy || !cursors.length,
                  onPress: () => read(cursors.slice(0, -1)),
                }),
                ui.text("Page " + (cursors.length + 1), { size: 12, color: "text-weak" }),
                ui.button({
                  text: "Next",
                  variant: "ghost",
                  disabled: busy || !page.next,
                  onPress: () => (page?.next ? read([...cursors, page.next]) : undefined),
                }),
              ])
            : null,
        ])
      }),
  })
  /** @param {TaskSession} scope @param {FoundTask} detail */
  return function open(scope, detail) {
    selected = { scope, detail }
    page = undefined
    cursors = []
    changed.Fire()
    Layout.OpenPanel("trajectory", { sessionId: scope.id })
    return read([])
  }
}

module.exports = { registerTaskTrajectory }
