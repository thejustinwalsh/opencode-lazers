import type { HostMessageClient } from "../core/host-messages.ts"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { timedHooks, timedRpc } from "../diagnostics/stall-probe.ts"
import { globalSettings } from "../projects/settings.ts"
import { readSession } from "../projects/read-access.ts"
import type { TaskRepository } from "../storage.ts"
import { externalDecider } from "./decision/deciders.ts"
import type { ConfiguredDecisions } from "./decision/configured.ts"
import { PlanningDecisions } from "./decision/step.ts"
import { currentRepoMap } from "../context/repo-map-store.ts"
import type { AgentRouteReader } from "../models/agent-route-apply.ts"
import {
  PROJECT_RECONCILIATION_INTERVAL_MS,
  sharedScheduler,
} from "../runner/scheduler-coordinator.ts"
import { mapPathsOf } from "./checks.ts"
import { planningHost, planningModel, type PlanningNative } from "./host.ts"
import { PlanningReviews, type PlanningReviewsDeps } from "./reviews.ts"
import { PlanningRpc } from "./rpc-contract.ts"
import { PlanningStore } from "./store.ts"
import { planningView } from "./read.ts"
import { revisionPublishers } from "../database-events.ts"

/** Settings select the native decision route and slicer for each new ask. */
export function createPlanningDecisions(
  decisions: ConfiguredDecisions,
  repository: TaskRepository,
  projectID: string,
): PlanningDecisions {
  return new PlanningDecisions({
    store: new PlanningStore(repository),
    projectKey: projectID,
    constants: () => ({ strategy: globalSettings(repository).decisionSlicer }),
    decider: async () => {
      const model = decisions.select()
      return model
        ? externalDecider(decisions.generate, { providerID: model.providerID, modelID: model.id })
        : undefined
    },
  })
}

type ContentPart = { type: string; text?: string }
type ContextMessage = { id?: string; role: string; content: unknown }

/** The user message's own text, for the fallback match when the host leaves a message id unset. */
function textOf(message: ContextMessage): string {
  return Array.isArray(message.content)
    ? (message.content as ContentPart[])
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("")
    : typeof message.content === "string"
      ? message.content
      : ""
}

/**
 * Delivers the decision note as one text part on the user message it is about, in the model
 * request only: storage and the transcript are untouched. Never throws.
 */
export function registerPlanningDecisionHooks(
  ctx: Pick<Plugin.Context, "session">,
  decisions: PlanningDecisions,
) {
  return timedHooks(ctx.session, "session").hook("context", (context) =>
    Effect.promise(async () => {
      try {
        if (String(context.agent) !== "architect") return
        const known = decisions.messagesFor(String(context.sessionID))
        if (!known.length) return
        for (const message of context.messages as unknown as ContextMessage[]) {
          if (message.role !== "user") continue
          // Match by message id; a message without one matches the recorded ask text instead.
          const match = known.find(
            (decision) =>
              (message.id !== undefined && message.id === decision.messageId) ||
              (message.id === undefined && textOf(message) === decision.askText),
          )
          if (!match) continue
          const note = await decisions.noteFor(String(context.sessionID), match.messageId)
          if (!note || !Array.isArray(message.content)) continue
          ;(message.content as ContentPart[]).push({ type: "text", text: note })
        }
      } catch {
        // The note is advisory; the request goes out unchanged.
      }
    }),
  )
}

/**
 * `lz.planning`: what a plan link needs to know the plan is this project's. The Plan panel reads
 * plans through the `planning.list` and `planning.detail` streams.
 */
export function registerPlanningRpc(
  ctx: Pick<Plugin.Context, "rpc" | "session" | "permission">,
  repository: TaskRepository,
  projectID: string,
) {
  const store = new PlanningStore(repository)
  const authorizeRead = (sessionID: string) =>
    Effect.promise(() => readSession(ctx, sessionID)).pipe(
      Effect.flatMap((session) => {
        if (
          !session ||
          session.id !== sessionID ||
          session.projectID !== projectID ||
          session.time.archived !== undefined
        )
          return Effect.die(
            new Error("Planning reads require a live session in this OpenCode project"),
          )
        // A fresh Desktop tab can inspect its plans before selecting an agent.
        if (!session.agent) return Effect.void
        return ctx.permission
          .assert({
            sessionID: Session.ID.make(session.id),
            agent: Agent.ID.make(session.agent),
            action: "read",
            resources: [repository.projectDirectory],
          })
          .pipe(Effect.orDie)
      }),
    )
  return Effect.gen(function* () {
    const rpc = yield* timedRpc(ctx.rpc).register(PlanningRpc, {
      nativeList: (input) =>
        authorizeRead(input.sessionID).pipe(
          Effect.map(() => {
            const page = store.planningPage(projectID, input.sessionID, input.after, input.limit)
            return {
              projectDirectory: repository.projectDirectory,
              items: page.items.map((row) => ({
                id: row.id,
                title: row.title,
                state: row.state,
                revision: row.revision,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
              })),
              next: page.next,
            }
          }),
        ),
      nativeDetail: (input) =>
        authorizeRead(input.sessionID).pipe(
          Effect.map(() => {
            const row = store.planning(input.planningID)
            if (!row || row.projectKey !== projectID || row.sessionId !== input.sessionID)
              return null
            const view = planningView(store, projectID, input.planningID)
            if (!view) return null
            const parents = view.body.plan.afterPlans
            const parentTitles = parents?.length
              ? repository.read((db) =>
                  JSON.parse(
                    db
                      .query<{ titles: string }, [string, string]>(
                        `SELECT json_group_object(plan_id,title) AS titles FROM task_schedule_plans
                      WHERE project_directory=? AND plan_id IN (SELECT value FROM json_each(?)) AND title IS NOT NULL`,
                      )
                      .get(repository.projectDirectory, JSON.stringify(parents))?.titles ?? "{}",
                  ),
                )
              : undefined
            return JSON.parse(JSON.stringify({ ...view, parentTitles }))
          }),
        ),
      resolve: (input) =>
        Effect.sync(() => {
          const row = store.planning(input.planningID)
          return row && row.projectKey === projectID
            ? ({
                status: "found",
                planningID: row.id,
                projectKey: row.projectKey,
                projectDirectory: row.projectDirectory,
              } as const)
            : ({ status: "not_found" } as const)
        }),
    })
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        revisionPublishers.publishRevisions(
          repository.path,
          JSON.stringify(["planning.changed", repository.projectDirectory]),
          {
            read: () => repository.version(),
            emit: (version) =>
              Effect.runPromise(
                rpc.events.emit("changed", {
                  projectDirectory: repository.projectDirectory,
                  version,
                }),
              ),
          },
        ),
      ),
      (close) => Effect.sync(close),
    )
    return rpc
  })
}

/** The review executor of one project, over the native session API and the repository map. */
export function createPlanningReviews(
  ctx: Pick<Plugin.Context, "session">,
  repository: TaskRepository,
  routes: AgentRouteReader | undefined,
  messages: HostMessageClient,
  native: PlanningNative,
  completion?: PlanningReviewsDeps["completion"],
): PlanningReviews {
  return new PlanningReviews({
    scope: { databasePath: repository.path, projectDirectory: repository.projectDirectory },
    store: new PlanningStore(repository),
    host: planningHost(ctx, messages, native),
    now: Date.now,
    mapFor: async (directory) => {
      const map = await currentRepoMap(repository, directory, repository.projectDirectory)
      return { text: map.text, hash: map.hash, tokens: map.tokens, paths: mapPathsOf(map.text) }
    },
    notify: async (sessionID, id, text) => {
      await Effect.runPromise(
        ctx.session.synthetic({
          sessionID: Session.ID.make(sessionID),
          id: SessionMessage.ID.make(id),
          text,
          resume: true,
          delivery: "queue",
          description: "LAZERS planning review",
          metadata: { lazersKind: "planning-review", lazersMessageID: id },
        }),
      )
    },
    title: (agent, revision) => `Planning ${agent} r${revision}`,
    model: () => planningModel(routes),
    completion,
  })
}

/**
 * One participant per project that advances open reviews no caller is waiting on, so a review
 * cut short by a restart settles and is reported without the Architect doing anything.
 */
export function registerPlanningReviewTicks(reviews: PlanningReviews, projectDirectory: string) {
  return Effect.acquireRelease(
    Effect.sync(() =>
      sharedScheduler.register(JSON.stringify(["planning", projectDirectory]), {
        intervalMs: PROJECT_RECONCILIATION_INTERVAL_MS,
        run: () => reviews.tick(),
        onError: () => undefined,
      }),
    ),
    (registration) => Effect.promise(() => registration.dispose()),
  )
}

/**
 * The text of one message of a session, for checking an Architect's quote of the conversation.
 * One point read by message ID; the conversation is never read.
 */
export function sessionMessageText(
  readMessage: (sessionID: string, messageID: string) => Promise<{ text: string } | undefined>,
) {
  return async (sessionID: string, messageID: string): Promise<string | undefined> =>
    (await readMessage(sessionID, messageID))?.text
}
