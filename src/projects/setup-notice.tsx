import { Command, type Plugin } from "@opencode/plugin/gui"
import { createEffect } from "solid-js"
import { Projects } from "./contract.ts"

type Ctx = Parameters<Plugin.Setup>[0]
/** What the notice needs of a session: its server, its id and where it runs. */
export type NoticeSession = Pick<
  NonNullable<ReturnType<Ctx["sessions"]["current"]>>,
  "id" | "server" | "directory"
>

const signal = (ctx: Ctx) => AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)])

/**
 * Starts the setup Architect session of the session's project and shows it. A failure is shown,
 * never thrown; the command, notice, and Settings all call this.
 */
export async function startSetupInSession(
  ctx: Ctx,
  session: NoticeSession,
  skillsOnly = false,
): Promise<boolean> {
  try {
    const outcome = await session.server.client
      .rpc(Projects)
      .startSetup(
        { sessionID: session.id, ...(skillsOnly ? { skillsOnly: true } : {}) },
        { location: { directory: session.directory }, signal: signal(ctx) },
      )
    if (!outcome.ok) {
      ctx.toast.show({
        title: "Could not start setup",
        description: outcome.message,
        variant: "error",
      })
      return false
    }
    ctx.tabs.open({ server: session.server.id, id: outcome.sessionID }, { focus: true })
    return true
  } catch {
    if (!ctx.signal.aborted)
      ctx.toast.show({
        title: "Could not start setup",
        description: "Try again.",
        variant: "error",
      })
    return false
  }
}

/**
 * Registers the setup command and notice. For each mounted session the notice asks whether its
 * project has a profile: none (and not dismissed) raises "Set up LAZERS for <CODE>" with Set up
 * and Dismiss. Each (project, state) is toasted at most once per window; closing a toast is not a dismissal. It is a
 * notice only: nothing here gates work.
 */
export function registerProjectSetup(ctx: Ctx): void {
  ctx.add(Command, {
    id: "project.setup",
    title: "Set up LAZERS for this project",
    section: "session",
    slash: { name: "lz-setup" },
    get enabled() {
      return Boolean(ctx.sessions.current())
    },
    async run() {
      const session = ctx.sessions.current()
      if (session) await startSetupInSession(ctx, session)
    },
  })
  ctx.add(Command, {
    id: "project.update-skills",
    title: "Update project skill assignments",
    section: "session",
    slash: { name: "lz-update-skills" },
    get enabled() {
      return Boolean(ctx.sessions.current())
    },
    async run() {
      const session = ctx.sessions.current()
      if (session) await startSetupInSession(ctx, session, true)
    },
  })
  const raised = new Set<string>()
  const check = async (session: NoticeSession) => {
    let status
    try {
      status = await session.server.client
        .rpc(Projects)
        .setupStatus(
          { sessionID: session.id },
          { location: { directory: session.directory }, signal: signal(ctx) },
        )
    } catch {
      return
    }
    if (!status.ok) return
    const mark = `${session.server.id}\n${status.key}\n${status.state}`
    if (raised.has(mark)) return
    if (status.skillReviewDue && !status.dismissed && status.state === "active") {
      raised.add(mark)
      ctx.toast.show({
        title: `Review installed skills for ${status.code}`,
        description: "Update which skills workers receive for each part of this repository.",
        actions: [
          { label: "Review skills", run: () => void startSetupInSession(ctx, session, true) },
        ],
      })
    }
    if (status.state === "none" && !status.dismissed) {
      raised.add(mark)
      ctx.toast.show({
        title: `Set up LAZERS for ${status.code}`,
        description: "Until then LAZERS uses the commands your Architect writes.",
        persistent: true,
        actions: [
          { label: "Set up", run: () => void startSetupInSession(ctx, session) },
          {
            label: "Dismiss",
            run: () =>
              void session.server.client
                .rpc(Projects)
                .dismissSetup(
                  { key: status.key },
                  { location: { directory: session.directory }, signal: signal(ctx) },
                )
                .catch(() => undefined),
          },
        ],
      })
    }
  }
  createEffect(() => {
    const current = ctx.sessions.current()
    if (current) void check(current)
  })
}
