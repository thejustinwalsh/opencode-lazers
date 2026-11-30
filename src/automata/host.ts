import type { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { DateTime, Effect } from "effect"
import { resolve } from "node:path"
import { isNativeInput, retainedNativeInputID } from "../runner/native-input.ts"
import { hostPage } from "../core/host-page.ts"
import {
  HOST_MESSAGE_PAGE_SIZE,
  latestMessages,
  trailingAssistants,
  type HostMessageClient,
} from "../core/host-messages.ts"
import { planningHost } from "../planning/host.ts"
import type { RunnerHost, WorktreeLocationRetirement } from "../runner/host.ts"
import type { NativeInboxClient } from "../runner/native.ts"
import type { AutomataModel } from "./contract.ts"
import { isWithin } from "./location.ts"
import type { DelegatedSessions } from "./ownership.ts"

/** Sessions per inventory page; pages repeat until the last. */
const SESSION_PAGE = 100

/** Work OpenCode's job ledger holds for a session until its result is delivered to it. */
export type OwnedJob = {
  id: string
  kind: string
  title: string
  startedAt: number
  ownerID?: string
  childID?: string
  /** Executing; otherwise ended, with its result not yet delivered. */
  running: boolean
}

/** A session the run's session started that is executing, or was cut off and may be resumed. */
export type OwnedChild = {
  id: string
  directory: string
  createdAt: number
  executing: boolean
}

/**
 * Input a session has admitted and not taken. `notice`: a result of its own delegated work.
 * `input`: a person's, or another LAZERS authority's. `other`: nobody's that the host names.
 */
export type PendingInput = {
  id: string
  kind: "notice" | "move" | "input" | "other"
  createdAt: number
  childID?: string
}

/**
 * What the host says now about a run's session and the native work it delegated. Native parentage
 * alone owns nothing: sessions another LAZERS authority owns are left out, with everything below
 * them. Delegated work is finished when OpenCode delivered its result, not when it exited.
 */
export type AutomataObservation =
  | { found: false }
  | {
      found: true
      directory: string
      /** Its turn is executing. */
      busy: boolean
      busyAt?: number
      idleAt?: number
      outcome?: "succeeded" | "failed" | "interrupted"
      /** A turn began, is not executing and recorded no end: OpenCode still holds its claim. */
      cutOff: boolean
      pending: PendingInput[]
      /** Open permission requests and forms of the family. */
      permissions: number
      forms: number
      children: OwnedChild[]
      jobs: OwnedJob[]
      /** The session and those it started, for the events that concern the run. */
      family: string[]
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
  /** `resume`: run the input it still holds, such as a person's, after the turn is stopped. */
  interrupt(sessionID: string, resume?: boolean): Promise<void>
  /** Withdraw admitted input the session has not taken. */
  cancelInput(sessionID: string, inputID: string): Promise<void>
  cancelJob(jobID: string): Promise<void>
  /** Whether the session took an input: it is a message of the conversation. */
  took(sessionID: string, messageID: string): Promise<boolean>
  /** The input of people and other authorities that the session has had since the run's message. */
  inputs(sessionID: string, messageID: string): Promise<string[]>
  /** Current taken input and queued ids at the same Stop action. */
  stopInputs(sessionID: string): Promise<string[]>
  /** When the session first took such input after a stop. */
  continuedAt(sessionID: string, stop: StopPoint): Promise<number | undefined>
  ownsStoppedSession(rootID: string, sessionID: string, stop: StopPoint): Promise<boolean>
  /** Unload a folder's location; anything but `evicted` or `not-loaded` leaves it in use. */
  retire(directory: string): Promise<WorktreeLocationRetirement>
  /** Where a session is placed now; undefined when it is gone. */
  directoryOf(sessionID: string): Promise<string | undefined>
  /** Every session placed in a folder or below it that changed since it was made. */
  sessionsWithin(folder: string, since: number): Promise<string[]>
  /** Loaded locations in a folder or below it. */
  loadedWithin(folder: string): Promise<string[]>
  /** Place a session in another folder, so it stays openable after its own is removed. */
  move(sessionID: string, directory: string): Promise<void>
}

/** Where in a session a stop fell: the input it had then, or when the host could not say, the time. */
export type StopPoint = {
  messageID: string
  since: number
  before?: readonly string[]
  sessions?: readonly string[]
  sessionInputs?: Readonly<Record<string, readonly string[]>>
}

/** Whether input came after a stop. A message's own time is when it was taken, not when it was sent. */
export const isAfterStop = (stop: StopPoint, id: string, at: number) =>
  stop.before ? !stop.before.includes(id) : at >= stop.since

/** What OpenCode names as the source of a delegated job's result (`metadata.source`). */
const JOB_SOURCES: ReadonlySet<unknown> = new Set([
  "shell",
  "subagent",
  "codemode",
  "generate_image",
  "generate_video",
])
type Metadata = Readonly<Record<string, unknown>> | undefined

/**
 * Whether the host wrote an input for the session's own delegated work, or to resume a turn after a
 * restart. The host also reports a LAZERS worker to its native parent: that is not the run's work.
 */
const isOwnNotice = (metadata: Metadata, delegated: DelegatedSessions) =>
  metadata?.notice === "restart" ||
  (JOB_SOURCES.has(metadata?.source) &&
    !(
      metadata?.source === "subagent" &&
      typeof metadata.childID === "string" &&
      delegated([metadata.childID]).size > 0
    ))

/** What a session took or holds that starts or steers a turn. */
type Input = { id: string; type: string; metadata?: Metadata }

/**
 * Who an input is from. OpenCode writes others inside a session's own turn, such as a loaded
 * instruction file or an output-limit continuation; only a person or a LAZERS authority that
 * identifies itself takes a session over.
 */
export function producerOf(
  input: Input,
  delegated: DelegatedSessions,
): "person" | "authority" | "host" | "unnamed" {
  if (input.type === "user" || input.type === "skill") return "person"
  const { metadata } = input
  if (isOwnNotice(metadata, delegated)) return "host"
  if (
    typeof metadata?.lazersMessageID === "string" ||
    typeof metadata?.lazersKind === "string" ||
    metadata?.source === "subagent"
  )
    return "authority"
  return "unnamed"
}
const isInput = (message: { type: string }) =>
  message.type === "user" || message.type === "skill" || message.type === "synthetic"
const isAnothers = (input: Input, messageID: string, delegated: DelegatedSessions) =>
  isInput(input) &&
  String(input.id) !== messageID &&
  ["person", "authority"].includes(producerOf(input, delegated))

/** When a conversation, newest first, first took another's input after a stop. */
export function takenOver(
  newestFirst: readonly (Input & { time: { created: unknown } })[],
  stop: StopPoint,
  delegated: DelegatedSessions,
): number | undefined {
  let earliest: number | undefined
  for (const message of newestFirst) {
    const at = millis(message.time.created)
    if (isAnothers(message, stop.messageID, delegated) && isAfterStop(stop, String(message.id), at))
      earliest = at
  }
  return earliest
}

/** Current input and native tool bindings within the family recorded by the user's Stop. */
export async function stoppedSessionOwned(
  rootID: string,
  sessionID: string,
  stop: StopPoint,
  messages: HostMessageClient,
  read: (id: string) => Promise<{ parentID?: string }>,
  delegated: DelegatedSessions,
  settled = false,
): Promise<boolean> {
  const chain: string[] = []
  for (let id: string | undefined = sessionID; id !== rootID;) {
    if (!id || chain.includes(id) || delegated([id]).size) return false
    chain.push(id)
    id = (await read(id)).parentID
  }
  chain.push(rootID)
  async function* history(id: string) {
    let cursor: string | undefined
    for (;;) {
      const page = await messages.message.list({
        sessionID: id,
        limit: HOST_MESSAGE_PAGE_SIZE,
        ...hostPage("desc", cursor),
      })
      yield* page.data
      const next = page.cursor.next
      if (!next) return
      if (next === cursor) throw new Error("Native stopped-turn cursor did not advance")
      cursor = next
    }
  }
  const isInput = (message: unknown) =>
    isNativeInput(message) || (message as { type?: string }).type === "skill"
  const initialInput = async (id: string) => {
    if (id === rootID) return stop.messageID
    const page = await messages.message.list({
      sessionID: id,
      type: "user",
      order: "asc",
      limit: 1,
    })
    return page.data[0]?.id
  }
  /** The first assigned child prompt is the run's even if native takes it after Stop. */
  const ownsInput = async (id: string, own: string, from?: string) => {
    let reached = from === undefined
    for await (const message of history(id)) {
      if (!reached) {
        if (message.id !== from) continue
        reached = true
      }
      if (
        message.id === own ||
        stop.sessionInputs?.[id]?.includes(message.id) ||
        (id === rootID && stop.before?.includes(message.id))
      )
        return true
      if (!isInput(message)) continue
      const metadata = message.metadata
      if (
        metadata?.source === "subagent" &&
        typeof metadata.childID === "string" &&
        !(await stoppedSessionOwned(
          rootID,
          metadata.childID,
          stop,
          messages,
          read,
          delegated,
          settled,
        ))
      )
        return false
      const producer = producerOf(message, delegated)
      if (producer === "unnamed" && settled) return false
      if (producer !== "person" && producer !== "authority") continue
      return false
    }
    return false
  }
  const own = await initialInput(sessionID)
  if (own && !(await ownsInput(sessionID, own))) return false
  // A later person's turn can start new native helpers. Native tool progress binds each helper
  // to its parent assistant, whose preceding input identifies that authority in retained order.
  for (let index = 0; index + 1 < chain.length; index++) {
    const child = chain[index]!
    const parent = chain[index + 1]!
    let assigned = false
    let bound = stop.sessions?.includes(child) === true
    for await (const message of history(parent)) {
      if (message.type === "assistant") {
        assigned ||= message.content.some(
          (part) =>
            part.type === "tool" &&
            part.name === "subagent" &&
            part.state.status !== "streaming" &&
            part.state.metadata?.sessionID === child,
        )
      }
      if (assigned && isInput(message)) {
        const parentOwn = await initialInput(parent)
        if (!parentOwn || !(await ownsInput(parent, parentOwn, message.id))) return false
        bound = true
        break
      }
    }
    if (!bound) return false
  }
  // Settlement does not change who owns the original input selected before the stop completed.
  return true
}

type Member = { id: string; directory: string; createdAt: number; busyAt: number; idleAt: number }
const KIND = { person: "input", authority: "input", host: "notice", unnamed: "other" } as const
export const millis = (value: unknown): number =>
  typeof value === "number" ? value : DateTime.isDateTime(value) ? DateTime.toEpochMillis(value) : 0

/** The sessions a session started, at any depth, without those another authority owns or theirs. */
async function descendants(
  client: NativeInboxClient,
  root: string,
  delegated: DelegatedSessions,
): Promise<Member[]> {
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
      const elsewhere = delegated(page.data.map((session) => String(session.id)))
      for (const session of page.data) {
        const id = String(session.id)
        if (id === root || found.has(id) || elsewhere.has(id)) continue
        found.set(id, {
          id,
          directory: session.location.directory,
          createdAt: millis(session.time?.created),
          busyAt: millis(session.time?.busy),
          idleAt: millis(session.time?.idle),
        })
        open.push(id)
      }
      const next = page.cursor.next
      if (!next || next === cursor) break
      cursor = next
    }
  }
  return [...found.values()]
}

/** The family's undelivered delegated work in OpenCode's job ledger. */
async function ownedJobs(
  client: NativeInboxClient,
  family: readonly string[],
  delegated: DelegatedSessions,
): Promise<OwnedJob[]> {
  const listed = await Promise.all(
    family.map((sessionID) => client.experimental.job.list({ sessionID })),
  )
  const jobs = listed.flat()
  const elsewhere = delegated(
    jobs.flatMap((job) => (job.kind === "subagent" ? [String(job.childSessionID)] : [])),
  )
  return jobs
    .filter((job) => job.kind !== "subagent" || !elsewhere.has(String(job.childSessionID)))
    .map((job) => ({
      id: job.id,
      kind: job.kind,
      ownerID: job.sessionID,
      ...(job.kind === "subagent" ? { childID: String(job.childSessionID) } : {}),
      title:
        job.kind === "shell"
          ? job.command
          : job.kind === "subagent"
            ? job.description
            : job.kind === "codemode"
              ? (job.title ?? "a script")
              : job.path,
      startedAt: job.time.started,
      running: job.status === "running",
    }))
}

/** Requests and forms the family has open in the locations it is placed in. */
async function openQuestions(
  client: NativeInboxClient,
  family: readonly Pick<Member, "id" | "directory">[],
) {
  const ids = new Set(family.map((member) => member.id))
  // A location that is not loaded holds none, and reading it would boot it.
  const loaded = new Set(
    (await client.debug.location.list()).map((location) => resolve(location.directory)),
  )
  let permissions = 0
  let forms = 0
  for (const directory of new Set(family.map((member) => member.directory))) {
    if (!loaded.has(resolve(directory))) continue
    const location = { location: { directory } }
    const [requests, questions] = await Promise.all([
      client.permission.request.list(location),
      client.form.list(location),
    ])
    permissions += requests.data.filter((entry) => ids.has(entry.sessionID)).length
    forms += questions.data.filter((entry) => ids.has(entry.sessionID)).length
  }
  return { permissions, forms }
}

const executing = (member: Pick<Member, "busyAt" | "idleAt">) =>
  member.busyAt > 0 && member.idleAt < member.busyAt

export function automataHost(
  ctx: Pick<Plugin.Context, "session">,
  runner: Pick<RunnerHost, "retireWorktreeLocation"> & {
    connected<A>(operation: (client: NativeInboxClient) => Promise<A>): Promise<A>
  },
  messages: HostMessageClient,
  delegated: DelegatedSessions = () => new Set(),
): AutomataHost {
  // Built per call: the context delegates to a live location, and one captured here could be disposed.
  const native = () => planningHost(ctx, messages)
  /** A session's own record; undefined when it is gone. */
  const read = (sessionID: string) =>
    Effect.runPromise(
      ctx.session.get({ sessionID: Session.ID.make(sessionID) }).pipe(
        Effect.map((session) => ({
          directory: String(session.location.directory),
          busyAt: millis(session.time.busy),
          idleAt: millis(session.time.idle),
          outcome: session.outcome,
        })),
        Effect.catch((error) =>
          ["Session.NotFoundError", "SessionNotFoundError"].includes(
            String((error as { _tag?: unknown })._tag),
          )
            ? Effect.succeed(undefined)
            : Effect.fail(error),
        ),
      ),
    )
  /** The conversation from its end back to the run's message, in the host's order. */
  async function* sinceRun(sessionID: string, messageID: string) {
    let cursor: string | undefined
    for (;;) {
      const page = await messages.message.list({
        sessionID: sessionID as never,
        limit: HOST_MESSAGE_PAGE_SIZE,
        ...hostPage("desc", cursor),
      })
      for (const message of page.data) {
        if (String(message.id) === messageID) return
        yield message
      }
      const next = page.cursor.next
      if (!next || next === cursor) return
      cursor = next
    }
  }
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
        const before = await read(sessionID)
        if (!before) return { found: false }
        const live = await runner.connected(async (client) => {
          const started = await descendants(client, sessionID, delegated)
          const family = [sessionID, ...started.map(({ id }) => id)]
          // Before the execution and inbox facts: OpenCode takes a job off its ledger only once the
          // result is in the session's inbox, so an empty ledger leaves it visible below.
          const jobs = await ownedJobs(client, family, delegated)
          const [active, inbox, questions] = await Promise.all([
            client.session.active(),
            client.session.inbox.list({ sessionID }),
            openQuestions(client, [{ id: sessionID, directory: before.directory }, ...started]),
          ])
          const children: OwnedChild[] = []
          for (const child of started) {
            const running = Object.hasOwn(active, child.id)
            // Listed as executing and not active: it ended in between, or was cut off.
            const now = !running && executing(child) ? await read(child.id) : undefined
            if (running || (now && executing(now)))
              children.push({
                id: child.id,
                directory: child.directory,
                createdAt: child.createdAt,
                executing: running,
              })
          }
          return {
            ...questions,
            family,
            jobs,
            children,
            active: Object.hasOwn(active, sessionID),
            pending: inbox.map((entry): PendingInput => ({
              id: String(entry.id),
              createdAt: millis(entry.time?.created),
              ...(entry.type === "synthetic" &&
              entry.payload.metadata?.source === "subagent" &&
              typeof entry.payload.metadata.childID === "string"
                ? { childID: entry.payload.metadata.childID }
                : {}),
              kind:
                entry.type === "move"
                  ? "move"
                  : entry.type === "compaction"
                    ? "other"
                    : KIND[
                        producerOf(
                          {
                            id: String(entry.id),
                            type: entry.type,
                            metadata: entry.payload.metadata,
                          },
                          delegated,
                        )
                      ],
            })),
          }
        })
        const after = await read(sessionID)
        if (!after) return { found: false }
        // A turn that began or ended between the reads makes them one mixed answer: read again.
        if (
          before.busyAt !== after.busyAt ||
          before.idleAt !== after.idleAt ||
          before.outcome !== after.outcome
        )
          continue
        const { active, ...facts } = live
        const ended = after.busyAt > 0 && !executing(after)
        const cutOff = !active && executing(after)
        return {
          found: true,
          directory: after.directory,
          ...facts,
          // The active inventory can keep a session whose turn the host already recorded as ended.
          busy: active && !(ended && after.outcome !== undefined && facts.pending.length === 0),
          ...(after.busyAt ? { busyAt: after.busyAt } : {}),
          ...(after.idleAt ? { idleAt: after.idleAt } : {}),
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
    async interrupt(sessionID, resume) {
      await Effect.runPromise(
        ctx.session.interrupt({
          sessionID: Session.ID.make(sessionID),
          ...(resume ? { resume: true } : {}),
        }),
      )
    },
    async cancelInput(sessionID, inputID) {
      await runner.connected((client) =>
        client.session.inbox.cancel({ sessionID, inboxID: inputID }),
      )
    },
    async cancelJob(jobID) {
      await runner.connected((client) => client.experimental.job.cancel({ id: jobID }))
    },
    took: (sessionID, messageID) =>
      runner.connected((client) =>
        client.session.message
          .get({ sessionID, messageID: SessionMessage.ID.make(messageID) })
          .then(
            () => true,
            (error: unknown) => {
              if ((error as { _tag?: unknown } | null)?._tag === "MessageNotFoundError")
                return false
              throw error
            },
          ),
      ),
    async inputs(sessionID, messageID) {
      // Held input first: one taken between the two reads is in the conversation.
      const held = await runner.connected((client) => client.session.inbox.list({ sessionID }))
      const found = held.filter((entry) => entry.type !== "move").map((entry) => String(entry.id))
      for await (const message of sinceRun(sessionID, messageID))
        if (isAnothers(message, messageID, delegated) || isNativeInput(message))
          found.push(String(message.id))
      return found
    },
    stopInputs: (sessionID) =>
      runner.connected(async (client) => {
        const held = await client.session.inbox.list({ sessionID })
        const taken = await retainedNativeInputID(client, sessionID)
        return [...new Set([...held.map((input) => String(input.id)), ...(taken ? [taken] : [])])]
      }),
    ownsStoppedSession: (rootID, sessionID, stop) =>
      stoppedSessionOwned(
        rootID,
        sessionID,
        stop,
        messages,
        (id) => Effect.runPromise(ctx.session.get({ sessionID: Session.ID.make(id) })),
        delegated,
      ),
    async continuedAt(sessionID, stop) {
      let earliest: number | undefined
      for await (const message of sinceRun(sessionID, stop.messageID)) {
        if (stop.before === undefined && millis(message.time.created) < stop.since) break
        const child = message.metadata?.source === "subagent" && message.metadata.childID
        const source =
          typeof child === "string" && !(await this.ownsStoppedSession(sessionID, child, stop))
            ? (ids: readonly string[]) => new Set([...delegated(ids), child])
            : delegated
        earliest = takenOver([message], stop, source) ?? earliest
      }
      return earliest
    },
    // A host without the method cannot say the folder is free.
    retire: async (directory) =>
      (await runner.retireWorktreeLocation?.(directory)) ?? "unavailable",
    directoryOf: async (sessionID) => (await read(sessionID))?.directory,
    async sessionsWithin(folder, since) {
      const found: string[] = []
      let cursor: string | undefined
      for (;;) {
        const page = await runner.connected((client) =>
          client.session.list({ limit: SESSION_PAGE, ...hostPage("desc", cursor) }),
        )
        // Newest change first: one placed here since the folder was made changed since then.
        for (const session of page.data) {
          if (millis(session.time.updated) < since) return found
          if (isWithin(folder, session.location.directory)) found.push(String(session.id))
        }
        const next = page.cursor.next
        if (!next || next === cursor) return found
        cursor = next
      }
    },
    loadedWithin: (folder) =>
      runner.connected(async (client) =>
        (await client.debug.location.list())
          .map((location) => String(location.directory))
          .filter((directory) => isWithin(folder, directory)),
      ),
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
