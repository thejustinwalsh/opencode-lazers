import { trailingAssistants, type HostMessageClient } from "../core/host-messages.ts"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { AbsolutePath } from "@opencode/schema/schema"
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect } from "effect"
import type { AgentRouteReader } from "../models/agent-route-apply.ts"
import type { ModelPolicy } from "../runner/schema.ts"
import { nativeSessionRead } from "../host-sessions/native-read.ts"
import { PLANNING_ROUTE_ID } from "./register.ts"
import type { NativeInboxClient } from "../runner/native.ts"
import { retainedNativeInputID } from "../runner/native-input.ts"
import { gambitInputState, type GambitInputState } from "../gambits/native-input.ts"
import { hostPage } from "../core/host-page.ts"

export type PlanningNative = {
  connected<A>(operation: (client: NativeInboxClient) => Promise<A>): Promise<A>
}

/** A native provider/model (and effort) reference, as `ModelPolicy` carries it. */
export type ModelRef = ModelPolicy

export type PlanningReply = {
  text: string
  /** The native finish reason of the last assistant message; `"length"` means truncated. */
  finish: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  model?: ModelRef
}

export type PlanningObservation =
  | { found: false }
  | {
      found: true
      updatedAt: number
      busyAt?: number
      idleAt?: number
      outcome?: "succeeded" | "failed" | "interrupted"
      /** Exact native input state, when the host can inspect the inbox/job ledger. */
      inputState?: GambitInputState
    }

/**
 * The small port the review executor uses to run a planning child session. Completion is read
 * from execution events (`busyAt` newer than the prompt, `idleAt` at or after `busyAt`), never
 * from `session.wait`, which can report idle before the prompt has run.
 */
export interface PlanningHost {
  /** Create a hidden child under `parentID`. An id that already exists is `"exists"`. */
  create(input: {
    id: string
    parentID: string
    agent: string
    model?: ModelRef
    directory: string
    title: string
  }): Promise<"created" | "exists">
  /**
   * Queue the prompt as message `messageID`. `directory` is the child's location, recorded for
   * the caller; the native prompt addresses the session by id.
   */
  prompt(input: {
    sessionID: string
    messageID: string
    text: string
    directory: string
  }): Promise<void>
  observe(sessionID: string, inputID?: string): Promise<PlanningObservation>
  /** The final assistant text of the last execution, with token counts summed over its steps. */
  reply(sessionID: string): Promise<PlanningReply | undefined>
  interrupt(sessionID: string): Promise<void>
  /** Withdraw this run's input and stop its turn. False while its native execution still drains. */
  stop(sessionID: string, messageID: string): Promise<boolean>
}

/**
 * The model the planning agents run on: the shared `lazers-planning` route, else the
 * Implementor's. Undefined means the registered agent's own route applies.
 */
export function planningModel(routes?: AgentRouteReader): ModelRef | undefined {
  return (routes?.(PLANNING_ROUTE_ID) ?? routes?.("lazers-implementor"))?.route
}

export function planningHost(
  ctx: Pick<Plugin.Context, "session">,
  messages: HostMessageClient,
  native?: PlanningNative,
): PlanningHost {
  const session = ctx.session
  const read = (sessionID: string) => nativeSessionRead(ctx, sessionID)
  return {
    async create(input) {
      const model = input.model
        ? {
            id: Model.ID.make(input.model.id),
            providerID: Provider.ID.make(input.model.providerID),
            ...(input.model.variant ? { variant: Model.VariantID.make(input.model.variant) } : {}),
          }
        : undefined
      try {
        await Effect.runPromise(
          session.create({
            id: Session.ID.make(input.id),
            parentID: Session.ID.make(input.parentID),
            agent: Agent.ID.make(input.agent),
            ...(model ? { model } : {}),
            location: { directory: AbsolutePath.make(input.directory) },
            title: input.title,
            metadata: { lazersPlanningRun: input.id },
          }),
        )
        return "created"
      } catch (error) {
        // The native API has no typed duplicate error: a failed create whose id now reads back
        // is the same session created earlier (ids are recorded before creation).
        if ((await read(input.id)).found) return "exists"
        throw error
      }
    },
    async prompt(input) {
      await Effect.runPromise(
        session.prompt({
          sessionID: Session.ID.make(input.sessionID),
          id: SessionMessage.ID.make(input.messageID),
          text: input.text,
        }),
      )
    },
    async observe(sessionID, inputID) {
      const observed = await read(sessionID)
      if (!observed.found) return { found: false }
      const { time, outcome } = observed.value
      const inputState =
        inputID && native
          ? await native.connected((client) =>
              gambitInputState(client, sessionID, inputID, async () => {
                const page = await messages.message.list({ sessionID, limit: 200 })
                return page.data.some((message) => message.id === inputID)
              }),
            )
          : undefined
      return {
        found: true,
        updatedAt: DateTime.toEpochMillis(time.updated),
        ...(time.busy ? { busyAt: DateTime.toEpochMillis(time.busy) } : {}),
        ...(time.idle ? { idleAt: DateTime.toEpochMillis(time.idle) } : {}),
        ...(outcome ? { outcome } : {}),
        ...(inputState ? { inputState } : {}),
      }
    },
    async reply(sessionID) {
      // The last execution's steps: every assistant message after the last user message,
      // read from the end of the conversation by page.
      const steps = await trailingAssistants(messages, sessionID)
      const last = [...steps].reverse().find((message) => message.content?.some(isText))
      if (!last) return undefined
      return {
        text: (last.content ?? [])
          .filter(isText)
          .map((part) => part.text)
          .join("\n"),
        finish: steps[steps.length - 1]?.finish ?? null,
        inputTokens: steps.reduce((sum, step) => sum + (step.tokens?.input ?? 0), 0),
        outputTokens: steps.reduce((sum, step) => sum + (step.tokens?.output ?? 0), 0),
        cacheReadTokens: steps.reduce((sum, step) => sum + (step.tokens?.cache.read ?? 0), 0),
        model: {
          providerID: last.model.providerID,
          id: last.model.id,
          ...(last.model.variant ? { variant: last.model.variant } : {}),
        },
      }
    },
    async interrupt(sessionID) {
      await Effect.runPromise(session.interrupt({ sessionID: Session.ID.make(sessionID) }))
    },
    async stop(sessionID, messageID) {
      if (!(await read(sessionID)).found) return true
      if (!native) throw new Error("Planning cancellation native inbox is unavailable")
      return native.connected(async (client) => {
        const queued = () => client.session.inbox.list({ sessionID })
        const wasQueued = (await queued()).some((entry) => entry.id === messageID)
        if (wasQueued) {
          try {
            await client.session.inbox.cancel({ sessionID, inboxID: messageID })
          } catch (error) {
            // It may have been taken while cancellation was in flight.
            if ((await queued()).some((entry) => entry.id === messageID)) throw error
          }
        }
        const active = await client.session.active()
        const taken = await retainedNativeInputID(client, sessionID)
        // A later user turn is not this cancelled review's work, idle or active.
        if (taken !== undefined && taken !== messageID) return true
        if (Object.hasOwn(active, sessionID)) {
          if (taken === undefined) return false
          await this.interrupt(sessionID)
        }
        const remaining = await queued()
        if (
          remaining.some((entry) => entry.id === messageID) ||
          Object.hasOwn(await client.session.active(), sessionID)
        )
          return false
        const current = await read(sessionID)
        if (!current.found) return true
        const busyAt = current.value.time.busy && DateTime.toEpochMillis(current.value.time.busy)
        const idleAt = current.value.time.idle && DateTime.toEpochMillis(current.value.time.idle)
        if (
          busyAt !== undefined &&
          (!current.value.outcome || idleAt === undefined || idleAt < busyAt)
        ) {
          // Reconciliation of an already-taken ID wakes an empty drain. It neither admits
          // another prompt nor propagates a location move through unrelated children.
          if (taken === messageID) {
            await this.prompt({
              sessionID,
              messageID,
              text: "",
              directory: current.value.location.directory,
            })
            return false
          }
          // The untaken input was withdrawn, so replay would re-admit it. Move in place only
          // while the descendants that native move actually reaches have no current work.
          if (remaining.some((entry) => entry.type === "move")) return false
          const parents = [current.value]
          const visited = new Set([sessionID])
          for (const parent of parents) {
            let cursor: string | undefined
            do {
              const page = await client.session.list({
                parentID: parent.id,
                directory: parent.location.directory,
                limit: 100,
                ...hostPage("asc", cursor),
              })
              for (const listed of page.data) {
                if (visited.has(listed.id)) continue
                visited.add(listed.id)
                const observed = await read(listed.id)
                if (!observed.found) continue
                const child = observed.value
                if (child.location.workspaceID !== parent.location.workspaceID) continue
                const busy = child.time.busy && DateTime.toEpochMillis(child.time.busy)
                const idle = child.time.idle && DateTime.toEpochMillis(child.time.idle)
                if (
                  Object.hasOwn(await client.session.active(), child.id) ||
                  (await client.session.inbox.list({ sessionID: child.id })).length ||
                  (busy !== undefined && (!child.outcome || idle === undefined || idle < busy))
                )
                  return false
                parents.push(child)
              }
              cursor = page.cursor.next ?? undefined
            } while (cursor)
          }
          await Effect.runPromise(
            session.move({
              sessionID: Session.ID.make(sessionID),
              directory: current.value.location.directory,
            }),
          )
          return false
        }
        return true
      })
    },
  }
}

const isText = (part: { type: string }): part is { type: "text"; text: string } =>
  part.type === "text"
