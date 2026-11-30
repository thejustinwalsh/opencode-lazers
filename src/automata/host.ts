import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { resolve } from "node:path"
import { hostPage } from "../core/host-page.ts"
import {
  latestMessages,
  trailingAssistants,
  type HostMessageClient,
} from "../core/host-messages.ts"
import { planningHost, type PlanningObservation } from "../planning/host.ts"
import type { RunnerHost, WorktreeLocationRetirement } from "../runner/host.ts"
import type { NativeInboxClient } from "../runner/native.ts"
import type { AutomataModel } from "./contract.ts"

/** Sessions per inventory page; pages repeat until the last. */
const SESSION_PAGE = 100

export type OwnedShell = { id: string; command: string; directory: string }

/**
 * What the host says now about a run's session and the sessions it started (its family). A shell
 * counts only when one of them started it: the folder is often a checkout other work shares.
 */
export type AutomataObservation =
  | { found: false }
  | {
      found: true
      /** Its turn is executing. */
      busy: boolean
      busyAt?: number
      idleAt?: number
      outcome?: "succeeded" | "failed" | "interrupted"
      /** A turn began, is not executing and recorded no end: a restarted server may resume it. */
      cutOff: boolean
      /** Input the session has admitted and not taken, by id. */
      pending: string[]
      /** Those of them the host wrote itself: results of commands and subagents it started. */
      notices: string[]
      /** Open permission requests and forms of the family. */
      permissions: number
      forms: number
      /** Sessions it started that are executing. */
      children: string[]
      /** Running shells the family started. */
      shells: OwnedShell[]
    }

/** What a session's turns recorded: the model and effort used, usage, and the closing text if any. */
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
  /** Withdraw admitted input the session has not taken. */
  cancelInput(sessionID: string, inputID: string): Promise<void>
  stopShell(shell: OwnedShell): Promise<void>
  /** Who wrote the newest input the session took. */
  newestInput(sessionID: string): Promise<"host" | { messageID: string } | undefined>
  /** Unload a folder's location; anything but `evicted` or `not-loaded` leaves it in use. */
  retire(directory: string): Promise<WorktreeLocationRetirement>
  /** Where a session is placed now; undefined when it is gone. */
  directoryOf(sessionID: string): Promise<string | undefined>
  /** Every session placed in a folder, archived ones and children included. */
  sessionsIn(directory: string): Promise<string[]>
  /** Place a session in another folder, so it stays openable after its own is removed. */
  move(sessionID: string, directory: string): Promise<void>
}

/**
 * Input the host writes for work it was running: a background command's or subagent's result, or the
 * notice that resumes a turn after a restart. Such input starts a turn nobody asked for.
 */
const isHostNotice = (metadata: Readonly<Record<string, unknown>> | undefined) =>
  metadata?.source === "shell" || metadata?.source === "subagent" || metadata?.notice === "restart"

type Member = { id: string; directory: string }

/** The sessions a session started, at any depth, in the native parent inventory. */
async function descendants(client: NativeInboxClient, root: string): Promise<Member[]> {
  const found = new Map<string, Member>()
  const open = [root]
  for (let parentID = open.shift(); parentID !== undefined; parentID = open.shift()) {
    let cursor: string | undefined
    for (;;) {
      const page = await client.session.list({
        parentID,
        limit: SESSION_PAGE,
        ...hostPage("desc", cursor),
      })
      for (const session of page.data) {
        const id = String(session.id)
        if (id === root || found.has(id)) continue
        found.set(id, { id, directory: session.location.directory })
        open.push(id)
      }
      const next = page.cursor.next
      if (!next || next === cursor) break
      cursor = next
    }
  }
  return [...found.values()]
}

/** Requests, forms and shells the family has open in the locations it is placed in. */
async function familyInventory(client: NativeInboxClient, family: readonly Member[]) {
  const ids = new Set(family.map((member) => member.id))
  // A location that is not loaded holds none of these, and reading it would boot it.
  const loaded = new Set(
    (await client.debug.location.list()).map((location) => resolve(location.directory)),
  )
  let permissions = 0
  let forms = 0
  const shells: OwnedShell[] = []
  for (const directory of new Set(family.map((member) => member.directory))) {
    if (!loaded.has(resolve(directory))) continue
    const location = { location: { directory } }
    const [requests, questions, running] = await Promise.all([
      client.permission.request.list(location),
      client.form.list(location),
      client.shell.list(location),
    ])
    permissions += requests.data.filter((entry) => ids.has(entry.sessionID)).length
    forms += questions.data.filter((entry) => ids.has(entry.sessionID)).length
    for (const shell of running.data)
      if (shell.status === "running" && ids.has(String(shell.metadata.sessionID)))
        shells.push({ id: shell.id, command: shell.command, directory })
  }
  return { permissions, forms, shells }
}

const executionOf = (seen: Extract<PlanningObservation, { found: true }>) =>
  JSON.stringify([seen.busyAt, seen.idleAt, seen.outcome])

export function automataHost(
  ctx: Pick<Plugin.Context, "session">,
  runner: Pick<RunnerHost, "retireWorktreeLocation"> & {
    connected<A>(operation: (client: NativeInboxClient) => Promise<A>): Promise<A>
  },
  messages: HostMessageClient,
): AutomataHost {
  // Built per call: the context delegates to a live location, and one captured here could be disposed.
  const native = () => planningHost(ctx, messages)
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
    prompt: (input) => native().prompt(input),
    async observe(sessionID) {
      for (;;) {
        const before = await native().observe(sessionID)
        if (!before.found) return { found: false }
        const directory = await this.directoryOf(sessionID)
        if (directory === undefined) return { found: false }
        const live = await runner.connected(async (client) => {
          const children = await descendants(client, sessionID)
          const [active, inbox, inventory] = await Promise.all([
            client.session.active(),
            client.session.inbox.list({ sessionID }),
            familyInventory(client, [{ id: sessionID, directory }, ...children]),
          ])
          return {
            ...inventory,
            active: Object.hasOwn(active, sessionID),
            pending: inbox.map((entry) => String(entry.id)),
            notices: inbox.flatMap((entry) =>
              entry.type === "synthetic" && isHostNotice(entry.payload.metadata)
                ? [String(entry.id)]
                : [],
            ),
            children: children
              .filter((child) => Object.hasOwn(active, child.id))
              .map(({ id }) => id),
          }
        })
        const after = await native().observe(sessionID)
        if (!after.found) return { found: false }
        // A turn that began or ended between the reads makes them one mixed answer: read again.
        if (executionOf(before) !== executionOf(after)) continue
        const { active, ...facts } = live
        const ended =
          after.busyAt !== undefined && after.idleAt !== undefined && after.idleAt >= after.busyAt
        // A turn that began, is not executing and recorded no end was cut off by its process.
        const cutOff = !active && after.busyAt !== undefined && !ended
        return {
          found: true,
          ...facts,
          // The active inventory can keep a session whose turn the host already recorded as ended.
          busy: active && !(ended && after.outcome !== undefined && facts.pending.length === 0),
          ...(after.busyAt === undefined ? {} : { busyAt: after.busyAt }),
          ...(after.idleAt === undefined ? {} : { idleAt: after.idleAt }),
          cutOff,
          ...(cutOff
            ? { outcome: "interrupted" as const }
            : ended && after.outcome
              ? { outcome: after.outcome }
              : {}),
        }
      }
    },
    async reply(sessionID) {
      const [newest] = await runner.connected(async (client) => {
        const page = await client.message.list({
          sessionID,
          type: "assistant",
          order: "desc",
          limit: 1,
        })
        return page.data.filter((message) => message.type === "assistant")
      })
      if (!newest) return undefined
      // The turn's closing text: a step that only called tools has none, so an earlier one's counts.
      const steps = await trailingAssistants(messages, sessionID)
      const texts = [...steps, ...(steps.length ? [] : [newest])].map((step) =>
        step.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
      )
      const { tokens } = await Effect.runPromise(
        ctx.session.get({ sessionID: Session.ID.make(sessionID) }),
      )
      return {
        text: texts.findLast((text) => text !== "") ?? "",
        model: {
          providerID: String(newest.model.providerID),
          id: String(newest.model.id),
          ...(newest.model.variant ? { variant: String(newest.model.variant) } : {}),
        },
        // The session is the run's own, so its totals are the run's, every turn included.
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        cacheReadTokens: tokens.cache.read,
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
    interrupt: (sessionID) => native().interrupt(sessionID),
    async cancelInput(sessionID, inputID) {
      await runner.connected((client) =>
        client.session.inbox.cancel({ sessionID, inboxID: inputID }),
      )
    },
    async stopShell(shell) {
      await runner.connected((client) =>
        client.shell.remove({ id: shell.id, location: { directory: shell.directory } }),
      )
    },
    async newestInput(sessionID) {
      for (const message of [...(await latestMessages(messages, sessionID))].reverse()) {
        if (message.type === "user") return { messageID: String(message.id) }
        if (message.type === "synthetic" && isHostNotice(message.metadata)) return "host"
      }
      return undefined
    },
    // A host without the method cannot say the folder is free.
    retire: async (directory) =>
      (await runner.retireWorktreeLocation?.(directory)) ?? "unavailable",
    directoryOf: (sessionID) =>
      Effect.runPromise(
        ctx.session.get({ sessionID: Session.ID.make(sessionID) }).pipe(
          Effect.map((session): string | undefined => session.location.directory),
          Effect.catch((error) =>
            ["Session.NotFoundError", "SessionNotFoundError"].includes(
              String((error as { _tag?: unknown })._tag),
            )
              ? Effect.succeed(undefined)
              : Effect.fail(error),
          ),
        ),
      ),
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
