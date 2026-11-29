import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { rmSync } from "node:fs"
import { makeCodeReviewFixture, type CodeReviewFixtureResources } from "../analysis/test-fixture.ts"
import { registerCodeReviewDiscussions } from "./rpc.ts"
import { makeCodeReviewReference } from "./links.ts"

const resources: CodeReviewFixtureResources = { roots: [], repositories: [] }
type DraftHandler = (input: unknown) => unknown
type NativeSession = {
  id: string
  projectID: string
  agent: string
  time: { archived?: number }
}

function registerDraftRpc(fixture: ReturnType<typeof makeCodeReviewFixture>) {
  const methods = new Map<string, Record<string, DraftHandler>>()
  const nativeCalls = { get: [] as string[], list: 0, create: 0, prompt: 0 }
  const sessions: Record<string, Effect.Effect<NativeSession, unknown>> = {
    ses_current: Effect.succeed({
      id: "ses_current",
      projectID: "project",
      agent: "architect",
      time: {},
    }),
    ses_owner: Effect.succeed({
      id: "ses_owner",
      projectID: "project",
      agent: "architect",
      time: {},
    }),
    ses_worker: Effect.succeed({
      id: "ses_worker",
      projectID: "project",
      agent: "lazers-implementor",
      time: {},
    }),
    ses_archived: Effect.succeed({
      id: "ses_archived",
      projectID: "project",
      agent: "architect",
      time: { archived: 1 },
    }),
    ses_foreign: Effect.succeed({
      id: "ses_foreign",
      projectID: "another-project",
      agent: "architect",
      time: {},
    }),
    ses_missing: Effect.fail(new Error("Native session is unavailable")),
    ses_mismatched: Effect.succeed({
      id: "ses_other",
      projectID: "project",
      agent: "architect",
      time: {},
    }),
    ses_recent: Effect.succeed({
      id: "ses_recent",
      projectID: "project",
      agent: "architect",
      time: {},
    }),
  }
  const context = {
    rpc: {
      register: (definition: unknown, handlers: object) => {
        methods.set((definition as { id: string }).id, handlers as Record<string, DraftHandler>)
        return Effect.succeed({})
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) => {
        nativeCalls.get.push(sessionID)
        return sessions[sessionID] ?? Effect.fail(new Error("Native session is unavailable"))
      },
      list: () => {
        nativeCalls.list++
        return Effect.succeed({
          data: [{ id: "ses_recent", projectID: "project", agent: "architect", time: {} }],
          cursor: {},
        })
      },
      create: () => {
        nativeCalls.create++
        return Effect.succeed({})
      },
      prompt: () => {
        nativeCalls.prompt++
        return Effect.succeed({})
      },
    },
    permission: { assert: () => Effect.void },
  }
  const ready = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* registerCodeReviewDiscussions(
          context as never,
          fixture.repository,
          fixture.runner,
          "project",
        )
      }),
    ),
  )
  return {
    nativeCalls,
    call: async (method: string, input: unknown) => {
      await ready
      const handler = methods.get("lazers.codeReviewDiscussions")?.[method]
      if (!handler) throw new Error(`Missing CodeReviewDiscussions.${method}`)
      return Effect.runPromise(handler(input) as never)
    },
  }
}

async function unplannedDraftFixture() {
  const fixture = makeCodeReviewFixture(resources)
  const rpc = registerDraftRpc(fixture)
  const comparison = await fixture.resolver.resolve(
    { taskID: fixture.taskID, mode: "attempt", attemptID: fixture.firstAttemptID } as never,
    new AbortController().signal,
  )
  const source = fixture.resolver.sourceIdentity(comparison, "head", "src/a.ts")
  const selection = "export const answer = 2"
  const thread = (await rpc.call("createThread", {
    sessionID: "ses_current",
    source,
    range: { startLine: 1, endLine: 1, startCol: 0, endCol: selection.length },
    requestID: "draft-routing-thread",
  })) as { id: string; anchor: { excerpt: string } }
  setTaskOrigin(fixture, "ses_owner")
  fixture.repository.atomic((db) => {
    db.query("DELETE FROM runner_attempts WHERE plan_id=? AND task_id=?").run(
      fixture.planID,
      fixture.taskID,
    )
    db.query("DELETE FROM runner_nodes WHERE plan_id=? AND task_id=?").run(
      fixture.planID,
      fixture.taskID,
    )
  })
  expect(fixture.repository.get(fixture.taskID)!.provenance).toMatchObject({
    projectID: "project",
    projectDirectory: fixture.repository.projectDirectory,
    sessionID: "ses_owner",
  })
  expect(
    fixture.repository.read(
      (db) =>
        db
          .query<{ owner: string }, [string, string]>(
            `SELECT p.owner FROM runner_nodes n JOIN runner_plans p ON p.id=n.plan_id
           WHERE p.project_directory=? AND n.task_id=?`,
          )
          .get(fixture.repository.projectDirectory, fixture.taskID)?.owner,
    ),
  ).toBeUndefined()
  return { fixture, rpc, thread, selection, source }
}

function setTaskOrigin(
  fixture: ReturnType<typeof makeCodeReviewFixture>,
  sessionID: string,
  projectID = "project",
) {
  const task = fixture.repository.get(fixture.taskID)!
  fixture.repository.atomic((db) =>
    db.query("UPDATE tasks SET body=? WHERE project_directory=? AND id=?").run(
      JSON.stringify({
        ...task,
        provenance: {
          ...task.provenance,
          projectID,
          projectDirectory: fixture.repository.projectDirectory,
          sessionID,
        },
      }),
      fixture.repository.projectDirectory,
      fixture.taskID,
    ),
  )
}

afterEach(() => {
  for (const repository of resources.repositories.splice(0)) repository.close()
  for (const root of resources.roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("unplanned worker-view drafts use the task's live native Architect origin", async () => {
  const { fixture, rpc, thread, selection, source } = await unplannedDraftFixture()
  const owner = fixture.repository.read(
    (db) =>
      db
        .query<{ owner: string }, [string]>("SELECT owner FROM runner_plans WHERE id=?")
        .get(fixture.planID)!.owner,
  )
  const draft = (await rpc.call("prepareDraft", {
    sessionID: "ses_worker",
    threadID: thread.id,
    intent: "request-fix",
  })) as {
    session: { status: string; sessionID?: string }
    reference: unknown
    quote: string
    note: string
  }

  expect({
    session: draft.session,
    lookups: rpc.nativeCalls.get,
  }).toMatchObject({
    session: { status: "available", sessionID: "ses_owner" },
    lookups: ["ses_current", "ses_worker", "ses_worker", "ses_owner"],
  })
  expect(draft.reference).toEqual(
    makeCodeReviewReference({
      threadID: thread.id,
      source,
      range: { startLine: 1, endLine: 1, startCol: 0, endCol: selection.length },
      taskReference: fixture.repository.referenceFor(fixture.taskID)!,
    }),
  )
  expect(draft.quote).toBe(selection)
  expect(draft.note).toContain(
    `Task objective: ${fixture.repository.get(fixture.taskID)!.proposal.objective}`,
  )
  expect(thread.anchor.excerpt).toBe(selection)
  expect(rpc.nativeCalls).toMatchObject({ list: 0, create: 0, prompt: 0 })
  expect(
    fixture.repository.read(
      (db) =>
        db
          .query<{ owner: string }, [string]>("SELECT owner FROM runner_plans WHERE id=?")
          .get(fixture.planID)!.owner,
    ),
  ).toBe(owner)
})

test("unplanned drafts reject invalid task origins without searching or creating a destination", async () => {
  const { fixture, rpc, thread } = await unplannedDraftFixture()
  for (const sessionID of [
    "ses_archived",
    "ses_foreign",
    "ses_worker",
    "ses_missing",
    "ses_mismatched",
  ]) {
    setTaskOrigin(fixture, sessionID)
    expect(
      await rpc.call("prepareDraft", {
        sessionID: "ses_worker",
        threadID: thread.id,
        intent: "ask",
      }),
    ).toMatchObject({
      session: { status: "unavailable", reason: "session-unavailable" },
    })
  }
  setTaskOrigin(fixture, "ses_owner", "another-project")
  expect(
    await rpc.call("prepareDraft", {
      sessionID: "ses_worker",
      threadID: thread.id,
      intent: "ask",
    }),
  ).toMatchObject({
    session: { status: "unavailable", reason: "session-unavailable" },
  })

  setTaskOrigin(fixture, "ses_archived")
  expect(
    await rpc.call("prepareDraft", {
      sessionID: "ses_current",
      threadID: thread.id,
      intent: "ask",
    }),
  ).toMatchObject({ session: { status: "available", sessionID: "ses_current" } })
  expect(rpc.nativeCalls).toMatchObject({ list: 0, create: 0, prompt: 0 })
})
