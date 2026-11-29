import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import type { TaskRepository } from "../../storage.ts"
import type { RunnerStore } from "../../runner/store.ts"
import { makeCodeReviewReference } from "./links.ts"
import { CodeReviewDraftSchema, type CodeReviewDraft, type CodeReviewThread } from "./contract.ts"
import { CodeReviewDiscussionStore } from "./store.ts"
import { privacyStats, safeText } from "../../trajectory/privacy.ts"

type SessionContext = Pick<Plugin.Context, "session">
type SessionInfo = {
  id: string
  projectID: string
  agent?: string
  time: { archived?: unknown }
}

const isArchitect = (session: SessionInfo, projectID: string) =>
  session.projectID === projectID &&
  session.agent === "architect" &&
  session.time.archived === undefined

type ArchitectDestination =
  | { status: "available"; sessionID: string }
  | { status: "unavailable"; reason: "no-architect" | "session-unavailable" }

const availableDestination = (sessionID: string): ArchitectDestination => ({
  status: "available",
  sessionID,
})
const unavailableDestination = (
  reason: "no-architect" | "session-unavailable" = "session-unavailable",
): ArchitectDestination => ({ status: "unavailable", reason })

function plannedOwner(runner: RunnerStore, taskID: string): string | undefined {
  const repository = runner.repository
  return repository.read((db) => {
    return db
      .query<{ owner: string }, [string, string]>(
        `SELECT p.owner
         FROM runner_nodes n JOIN runner_plans p ON p.id=n.plan_id
         WHERE p.project_directory=? AND n.task_id=?
         ORDER BY p.rowid DESC LIMIT 1`,
      )
      .get(repository.projectDirectory, taskID)?.owner
  })
}

async function getSession(
  context: SessionContext,
  sessionID: string,
): Promise<SessionInfo | undefined> {
  try {
    const session = await Effect.runPromise(
      context.session.get({ sessionID: Session.ID.make(sessionID) }),
    )
    return {
      id: String(session.id),
      projectID: String(session.projectID),
      agent: session.agent ? String(session.agent) : undefined,
      time: session.time,
    }
  } catch {
    return undefined
  }
}

async function currentProjectSession(
  context: SessionContext,
  sessionID: string,
  projectID: string,
): Promise<SessionInfo | undefined> {
  const session = await getSession(context, sessionID)
  return session?.id === sessionID && session.projectID === projectID ? session : undefined
}

async function currentArchitectSession(
  context: SessionContext,
  sessionID: string,
  projectID: string,
): Promise<string | undefined> {
  const session = await getSession(context, sessionID)
  return session && session.id === sessionID && isArchitect(session, projectID)
    ? session.id
    : undefined
}

async function currentArchitect(
  context: SessionContext,
  projectID: string,
  owner: string | undefined,
): Promise<ArchitectDestination> {
  if (!owner) return unavailableDestination("no-architect")
  const sessionID = await currentArchitectSession(context, owner, projectID)
  return sessionID ? availableDestination(sessionID) : unavailableDestination()
}

async function taskOriginArchitect(
  context: SessionContext,
  projectID: string,
  projectDirectory: string,
  taskOrigin: {
    projectID: string
    projectDirectory: string
    sessionID: string
  },
): Promise<ArchitectDestination> {
  if (!taskOrigin.sessionID) return unavailableDestination("no-architect")
  if (taskOrigin.projectID !== projectID || taskOrigin.projectDirectory !== projectDirectory)
    return unavailableDestination()
  const sessionID = await currentArchitectSession(context, taskOrigin.sessionID, projectID)
  return sessionID ? availableDestination(sessionID) : unavailableDestination()
}

async function unplannedArchitect(
  context: SessionContext,
  projectID: string,
  projectDirectory: string,
  callerSessionID: string,
  taskOrigin: {
    projectID: string
    projectDirectory: string
    sessionID: string
  },
): Promise<ArchitectDestination> {
  const caller = await currentProjectSession(context, callerSessionID, projectID)
  if (!caller) return unavailableDestination()
  if (isArchitect(caller, projectID)) return availableDestination(caller.id)
  return taskOriginArchitect(context, projectID, projectDirectory, taskOrigin)
}

/** Prepare a user-sendable draft; it never creates or adopts a native session. */
export async function prepareReviewDraft(input: {
  context: SessionContext
  repository: TaskRepository
  runner: RunnerStore
  store: CodeReviewDiscussionStore
  projectID: string
  sessionID: string
  thread: CodeReviewThread
  intent: "ask" | "request-fix"
}): Promise<CodeReviewDraft> {
  const { thread } = input
  const task = input.repository.get(thread.taskID)
  if (!task) throw new Error("Review task is unavailable in this project")
  const reference = input.repository.referenceFor(thread.taskID) ?? thread.taskID
  const comments = input.store.latestComments(thread.id, 20)
  const owner = plannedOwner(input.runner, thread.taskID)
  const session = owner
    ? await currentArchitect(input.context, input.projectID, owner)
    : await unplannedArchitect(
        input.context,
        input.projectID,
        input.repository.projectDirectory,
        input.sessionID,
        task.provenance,
      )
  const line = thread.anchor.range.startLine
  const end = thread.anchor.range.endLine
  const noteParts = [
    `${input.intent === "ask" ? "Ask about" : "Request a fix for"} the pinned review discussion on ${reference}.`,
    `Task objective: ${task.proposal.objective}`,
    ...task.proposal.constraints.map((constraint) => `Task constraint: ${constraint}`),
    ...task.proposal.acceptance.map((item) => `Acceptance ${item.id}: ${item.assertion}`),
    ...task.proposal.verification.map((check) => `Check ${check.id}: ${check.command}`),
    `File: ${thread.anchor.source.path}:${line}${end === line ? "" : `-${end}`}`,
    `Thread state: ${thread.state}.`,
    ...(thread.correctionTaskID
      ? [`Existing same-goal correction: ${thread.correctionTaskID}.`]
      : []),
    ...comments.comments.map(
      (comment) =>
        `${comment.authorSessionID} (${new Date(comment.createdAt).toISOString()}): ${comment.body}`,
    ),
    ...(comments.omitted
      ? [
          `${comments.omitted} earlier comment(s) are omitted; read the discussion for the full history.`,
        ]
      : []),
  ]
  const note = safeText(noteParts.join("\n"), privacyStats(), 10_000)
  return CodeReviewDraftSchema.parse({
    session,
    reference: makeCodeReviewReference({
      threadID: thread.id,
      source: thread.anchor.source,
      range: thread.anchor.range,
      taskReference: reference,
    }),
    quote: thread.anchor.excerpt,
    note,
  })
}
