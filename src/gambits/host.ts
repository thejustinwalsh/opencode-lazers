import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { AbsolutePath } from "@opencode/schema/schema"
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect } from "effect"
import type { HostMessageClient } from "../core/host-messages.ts"
import { trailingAssistants } from "../core/host-messages.ts"
import { hostPage } from "../core/host-page.ts"
import { nativeSessionRead } from "../host-sessions/native-read.ts"
import type { ModelPolicy } from "../runner/schema.ts"

export type GambitSessionObservation =
  | { found: false }
  | {
      found: true
      id: string
      projectID: string
      agent: string | null
      directory: string
      archived: boolean
      busyAt?: number
      idleAt?: number
      updatedAt: number
      runID?: string
      outcome?: "succeeded" | "failed" | "interrupted"
    }

export type GambitReply = {
  text: string
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
}

export interface GambitHost {
  validateParent(sessionID: string, projectID: string): Promise<boolean>
  create(input: {
    id: string
    parentSessionID: string
    projectID: string
    directory: string
    route: ModelPolicy
    title: string
    runID: string
  }): Promise<"created" | "exists">
  hasPrompt(sessionID: string, messageID: string): Promise<boolean>
  prompt(input: { sessionID: string; messageID: string; text: string }): Promise<void>
  observe(sessionID: string): Promise<GambitSessionObservation>
  reply(sessionID: string): Promise<GambitReply | undefined>
  interrupt(sessionID: string): Promise<void>
}

export function createGambitHost(
  ctx: Pick<Plugin.Context, "session">,
  messages: HostMessageClient,
): GambitHost {
  const session = ctx.session
  const read = (sessionID: string) => nativeSessionRead(ctx, sessionID)
  return {
    async validateParent(sessionID, projectID) {
      const current = await read(sessionID)
      if (!current.found) return false
      const info = current.value
      return (
        String(info.id) === sessionID &&
        String(info.projectID) === projectID &&
        String(info.agent) === "architect" &&
        info.time.archived === undefined
      )
    },
    async create(input) {
      const model = {
        providerID: Provider.ID.make(input.route.providerID),
        id: Model.ID.make(input.route.id),
        ...(input.route.variant ? { variant: Model.VariantID.make(input.route.variant) } : {}),
      }
      try {
        await Effect.runPromise(
          session.create({
            id: Session.ID.make(input.id),
            parentID: Session.ID.make(input.parentSessionID),
            agent: Agent.ID.make("gambit-builder"),
            model,
            location: { directory: AbsolutePath.make(input.directory) },
            title: input.title,
            metadata: { lazersGambitRun: input.runID },
          }),
        )
        return "created"
      } catch (error) {
        if ((await read(input.id)).found) return "exists"
        throw error
      }
    },
    async hasPrompt(sessionID, messageID) {
      let cursor: string | undefined
      const seen = new Set<string>()
      for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
        const page = await messages.message.list({
          sessionID: sessionID as never,
          limit: 50,
          ...hostPage("desc", cursor),
        })
        if (page.data.some((message) => String(message.id) === messageID)) return true
        const next = page.cursor.next
        if (!next || seen.has(next)) return false
        seen.add(next)
        cursor = next
      }
      return false
    },
    async prompt(input) {
      if (await this.hasPrompt(input.sessionID, input.messageID)) return
      await Effect.runPromise(
        session.prompt({
          sessionID: Session.ID.make(input.sessionID),
          id: SessionMessage.ID.make(input.messageID),
          text: input.text,
        }),
      )
    },
    async observe(sessionID) {
      const current = await read(sessionID)
      if (!current.found) return { found: false }
      const info = current.value
      return {
        found: true,
        id: String(info.id),
        projectID: String(info.projectID),
        agent: info.agent ? String(info.agent) : null,
        directory: String(info.location.directory),
        archived: info.time.archived !== undefined,
        updatedAt: DateTime.toEpochMillis(info.time.updated),
        ...(typeof (info.metadata as Record<string, unknown> | undefined)?.lazersGambitRun ===
        "string"
          ? {
              runID: (info.metadata as Record<string, unknown>).lazersGambitRun as string,
            }
          : {}),
        ...(info.time.busy ? { busyAt: DateTime.toEpochMillis(info.time.busy) } : {}),
        ...(info.time.idle ? { idleAt: DateTime.toEpochMillis(info.time.idle) } : {}),
        ...(info.outcome ? { outcome: info.outcome } : {}),
      }
    },
    async reply(sessionID) {
      const steps = await trailingAssistants(messages, sessionID)
      const last = [...steps].reverse().find((message) => message.content?.some(isText))
      if (!last) return undefined
      const sum = (values: Array<number | undefined>) =>
        values.some((value) => value !== undefined)
          ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
          : null
      return {
        text: (last.content ?? [])
          .filter(isText)
          .map((part) => part.text)
          .join("\n"),
        inputTokens: sum(steps.map((step) => step.tokens?.input)),
        outputTokens: sum(steps.map((step) => step.tokens?.output)),
        cacheReadTokens: sum(steps.map((step) => step.tokens?.cache.read)),
      }
    },
    async interrupt(sessionID) {
      await Effect.runPromise(session.interrupt({ sessionID: Session.ID.make(sessionID) }))
    },
  }
}

const isText = (part: { type: string }): part is { type: "text"; text: string } =>
  part.type === "text"
