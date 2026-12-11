import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs"
import { afterEach } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { Agent, Location, type Plugin } from "@opencode/plugin/effect"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { ProjectIndex } from "../../src/context/index.ts"
import { nativeContextPermission } from "../../src/context/tools.ts"
import { registerTaskTools } from "../../src/tools.ts"
import { TaskRepository } from "../../src/storage.ts"
import { installRequiredDatabase } from "../../src/storage/installation/required.ts"
import { validProposal } from "../proposal.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { git } from "../../src/runner/artifacts.ts"

type RegisteredTool = Parameters<ToolEditor["add"]>[0]
const cleanups = new Set<() => void>()
afterEach(() => {
  for (const close of cleanups) close()
})
const context = (agent: string) =>
  ({
    sessionID: Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand("SessionID")))(
      "ses_source_worker",
    ),
    agent: Agent.ID.make(agent),
    messageID: Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand("Session.Message.ID")))(
      "source-input",
    ),
    id: Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand("Tool.CallID")))("source-call"),
    progress: () => Effect.void,
  }) as unknown as Parameters<RegisteredTool["execute"]>[1]

/** Distinct current/canonical roots, registered task tools and native permission resource adapter. */
export async function sourceFixture(references: string[]) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "worker-context-source-")))
  const canonical = join(home, "canonical")
  const worker = join(home, "worker")
  for (const path of [canonical, worker]) {
    mkdirSync(path)
    git(path, ["init", "--initial-branch=main"])
    git(path, ["commit", "--allow-empty", "-m", "test: establish source base"])
  }
  const repository = new TaskRepository(join(home, "tasks.sqlite"), canonical)
  installRequiredDatabase(repository, {
    projectDirectory: canonical,
    projectID: "project",
    options: {},
  })
  const tools = new Map<string, RegisteredTool>()
  const denied = new Set<string>()
  const reads: string[] = []
  const ctx = {
    location: Schema.decodeUnknownSync(Location.Info)({
      directory: worker,
      project: { id: "project", directory: canonical, canonical },
    }),
    permission: {
      assert: ({ action, resources }: { action: string; resources: string[] }) => {
        if (action !== "read") return Effect.void
        reads.push(...resources)
        return resources.some((path) => denied.has(path))
          ? Effect.die(new Error("Denied source"))
          : Effect.void
      },
    },
    tool: {
      transform: (callback: (editor: ToolEditor) => void) =>
        Effect.sync(() => {
          callback({
            add: (tool) => tools.set(tool.name, tool),
            list: () => [],
            get: () => undefined,
            update: () => {},
            remove: () => {},
            namespace: () => {},
          })
          return { dispose: Effect.void }
        }),
    },
  } as unknown as Plugin.Context
  const index = new ProjectIndex(
    worker,
    join(home, "cache"),
    repository,
    nativeContextPermission(ctx),
  )
  const close = () => {
    cleanups.delete(close)
    index.close()
    repository.close()
    rmSync(home, { recursive: true, force: true })
  }
  cleanups.add(close)
  await Effect.runPromise(Effect.scoped(registerTaskTools(ctx, repository, index)))
  const result = await Effect.runPromise(
    tools.get("lz-submit-task")!.execute(
      {
        ...validProposal(),
        idempotencyKey: "source-task",
        context: references.map((reference) => ({ reference, revision: null })),
        guidance: "Inspect the explicitly referenced files.",
      },
      context("architect"),
    ),
  )
  const taskID = JSON.parse(String(result.content)).taskID as string
  const store = new RunnerStore(repository)
  const task = repository.get(taskID)!
  const { planID } = store.submit(
    {
      requestID: "source-plan",
      objective: "Explicit source origin",
      baseCommit: "a".repeat(40),
      nodes: [{ taskID, revision: 1 }],
      dependencies: [],
      integrationOrder: [taskID],
      acceptance: task.proposal.acceptance,
      verification: task.proposal.verification,
    },
    "owner",
  )
  repository.atomic((db) =>
    db
      .query(
        `INSERT INTO runner_attempts
    (id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at)
    VALUES(?,?,?,1,'ses_source_worker','source-input',?,?,'{"agent":"lazers-implementor"}','running',1)`,
      )
      .run(crypto.randomUUID(), planID, taskID, worker, git(worker, ["rev-parse", "HEAD"])),
  )
  return {
    home,
    canonical,
    worker,
    repository,
    store,
    planID,
    taskID,
    reads,
    denied,
    fetch: async () =>
      String(
        (
          await Effect.runPromise(
            tools.get("lz-get-task")!.execute({ taskID }, context("lazers-implementor")),
          )
        ).output,
      ),
    close,
  }
}
