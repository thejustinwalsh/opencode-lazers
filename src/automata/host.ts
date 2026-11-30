import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { latestMessages, type HostMessageClient } from "../core/host-messages.ts"
import { hostPage } from "../core/host-page.ts"
import { planningHost } from "../planning/host.ts"
import type { RunnerHost } from "../runner/host.ts"
import type { AutomataModel } from "./contract.ts"

/** Sessions per inventory page; pages repeat until the last. */
const SESSION_PAGE = 100

/** What the host says about a run's session now. Nothing here is remembered from an earlier read. */
export type AutomataObservation =
  | { found: false }
  | {
      found: true
      busy: boolean
      busyAt?: number
      idleAt?: number
      outcome?: "succeeded" | "failed" | "interrupted"
      /** Input the session has admitted and not taken. */
      pendingInput: boolean
      permissions: number
      forms: number
      /** Running shells in its folder and active child sessions. */
      background: number
    }

export type AutomataReply = {
  text: string
  model?: AutomataModel
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
}

/**
 * The native session calls an Automata run makes. `create` and `prompt` are keyed by ids recorded
 * before the call, and OpenCode answers a repeated id with the session or input it already has
 * (`core/session.ts` create, `session/inbox.ts` reconcile), so a launch can be repeated after a
 * lost response or a restart.
 */
export interface AutomataHost {
  create(input: {
    id: string
    agent: string
    model?: AutomataModel
    directory: string
    title: string
    metadata: Record<string, string>
  }): Promise<void>
  prompt(input: {
    sessionID: string
    messageID: string
    text: string
    directory: string
  }): Promise<void>
  observe(sessionID: string): Promise<AutomataObservation>
  reply(sessionID: string): Promise<AutomataReply | undefined>
  /** The host's own error for the session's newest turn. */
  failure(sessionID: string): Promise<string | undefined>
  interrupt(sessionID: string): Promise<void>
  /** Unload a folder's location; a session in it keeps running it loaded. */
  retire(directory: string): Promise<void>
  /** Every session placed in a folder, archived ones and children included. */
  sessionsIn(directory: string): Promise<string[]>
  /** Place a session in another folder, so it stays openable after its own is removed. */
  move(sessionID: string, directory: string): Promise<void>
}

export function automataHost(
  ctx: Pick<Plugin.Context, "session">,
  runner: Pick<RunnerHost, "session" | "retireWorktreeLocation">,
  messages: HostMessageClient,
): AutomataHost {
  const native = planningHost(ctx, messages)
  return {
    async create(input) {
      const model = input.model
        ? {
            id: Model.ID.make(input.model.id),
            providerID: Provider.ID.make(input.model.providerID),
            ...(input.model.variant ? { variant: Model.VariantID.make(input.model.variant) } : {}),
          }
        : undefined
      await Effect.runPromise(
        ctx.session.create({
          id: Session.ID.make(input.id),
          agent: Agent.ID.make(input.agent),
          ...(model ? { model } : {}),
          location: { directory: AbsolutePath.make(input.directory) },
          title: input.title,
          metadata: input.metadata,
        }),
      )
    },
    prompt: (input) => native.prompt(input),
    async observe(sessionID) {
      const session = await runner.session(sessionID, { messages: false })
      if (!session) return { found: false }
      // Read after the live state: a turn that began in between shows as one that began.
      const execution = await native.observe(sessionID)
      if (!execution.found) return { found: false }
      if (session.observationUnstable)
        throw new Error("The session changed while it was being read")
      return {
        found: true,
        busy: session.busy,
        ...(execution.busyAt === undefined ? {} : { busyAt: execution.busyAt }),
        ...(execution.idleAt === undefined ? {} : { idleAt: execution.idleAt }),
        ...(session.outcome ? { outcome: session.outcome } : {}),
        pendingInput: session.pendingInput ?? false,
        permissions: session.pendingPermissions ?? 0,
        forms: session.pendingForms ?? 0,
        background: (session.runningShells ?? 0) + (session.activeChildren ?? 0),
      }
    },
    async reply(sessionID) {
      const reply = await native.reply(sessionID)
      if (!reply) return undefined
      return {
        text: reply.text,
        ...(reply.model ? { model: reply.model } : {}),
        inputTokens: reply.inputTokens,
        outputTokens: reply.outputTokens,
        cacheReadTokens: reply.cacheReadTokens,
      }
    },
    async failure(sessionID) {
      for (const message of [...(await latestMessages(messages, sessionID))].reverse()) {
        if ((message.type === "idle" || message.type === "assistant") && message.error)
          return message.error.message || message.error.type
        if (message.type === "user") return undefined
      }
      return undefined
    },
    interrupt: (sessionID) => native.interrupt(sessionID),
    async retire(directory) {
      await runner.retireWorktreeLocation?.(directory)
    },
    async sessionsIn(directory) {
      const found: string[] = []
      let cursor: Session.ListCursor | undefined
      for (;;) {
        const page = await Effect.runPromise(
          ctx.session.list({
            directory: AbsolutePath.make(directory),
            limit: SESSION_PAGE,
            ...hostPage("desc", cursor),
          }),
        )
        found.push(...page.data.map((session) => String(session.id)))
        const next = page.cursor.next
        if (!next || next === cursor) return found
        cursor = next
      }
    },
    async move(sessionID, directory) {
      await Effect.runPromise(
        ctx.session.move({
          sessionID: Session.ID.make(sessionID),
          directory: AbsolutePath.make(directory),
        }),
      )
    },
  }
}
