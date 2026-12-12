import { afterEach } from "bun:test"
import { Agent, Location } from "@opencode/plugin/effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Effect, Schema } from "effect"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../../src/storage.ts"
import { RunnerStore, type AttemptRow } from "../../../src/runner/store.ts"
import { ProjectIndex } from "../../../src/context/index.ts"
import { installRequiredDatabase } from "../../../src/storage/installation/required.ts"
import { registerProject } from "../../../src/project-key.ts"
import { registerTaskTools } from "../../../src/tools.ts"
import { GambitStore } from "../../../src/gambits/store.ts"
import { scanPackageUsage } from "../../../src/gambits/inventory.ts"
import { candidatePayload, parseBuilderResult } from "../../../src/gambits/candidate.ts"
import { validProposal } from "../../proposal.ts"
import { fingerprint } from "../../../src/identity.ts"

type RegisteredTool = Parameters<ToolEditor["add"]>[0]
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})
export const callContext = (session = "worker", agent = "lazers-implementor") =>
  ({
    sessionID: Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand("SessionID")))(session),
    agent: Agent.ID.make(agent),
    messageID: Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand("Session.Message.ID")))(
      "tool-message",
    ),
    id: Schema.decodeUnknownSync(Schema.String.pipe(Schema.brand("Tool.CallID")))("call"),
    progress: () => Effect.void,
  }) as unknown as Parameters<RegisteredTool["execute"]>[1]

export function writeSignalProject(root: string) {
  mkdirSync(join(root, "src"), { recursive: true })
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture", dependencies: { "solid-js": "^1.9.0" } }),
  )
  writeFileSync(
    join(root, "bun.lock"),
    JSON.stringify({
      lockfileVersion: 2,
      workspaces: { "": { name: "fixture", dependencies: { "solid-js": "^1.9.0" } } },
      packages: { "solid-js": ["solid-js@1.9.18", "", {}] },
    }),
  )
  writeFileSync(
    join(root, "src/main.ts"),
    'import { createSignal } from "solid-js"\nexport const signal = createSignal(0)\n',
  )
}

export async function seedGambits(root: string, repository: TaskRepository, projectKey: string) {
  const gambits = new GambitStore(repository)
  const startedAt = Date.now()
  const inventory = await scanPackageUsage({
    root,
    source: { include: ["src/**/*.ts"], exclude: [] },
    sourceOrigin: "derived",
    read: async (path) => {
      const content = await Bun.file(join(root, path))
        .text()
        .catch(() => undefined)
      return content === undefined ? undefined : { content, hash: String(Bun.hash(content)) }
    },
  })
  const stored = gambits.saveInventory(projectKey, inventory)
  const run = gambits.createRun({
    projectKey,
    inventoryID: stored.id,
    purpose: "initialize",
    parentSessionID: "owner",
    sessionID: "builder",
    messageID: "builder-input",
    route: { providerID: "exact", id: "builder" },
    inputHash: "hash",
    inventorySpan: { startedAt, endedAt: Date.now() },
  })
  const candidateInput = {
    gambitID: "signal-owner",
    packageName: "solid-js",
    packageVersion: "1.9.18",
    apis: ["createSignal"],
    paths: ["src/main.ts"],
    situation: "When changing signal ownership.",
    pitfall: "Signal owner disposed unexpectedly",
    action: "Preserve the signal owner until its consumers finish.",
    example: "ORIGINAL-EXAMPLE",
    sources: [
      {
        url: "https://example.test/solid/1.9.18",
        title: "Exact version",
        retrievedAt: "2026-11-30T00:00:00Z",
        appliesTo: "solid-js@1.9.18",
      },
    ],
  }
  const parsed = parseBuilderResult(
    JSON.stringify({ selections: [], candidates: [candidateInput] }),
    inventory,
  )
  const valid = parsed.candidates[0]!
  const candidate = gambits.addCandidate({
    projectKey,
    runID: run.id,
    gambitID: candidateInput.gambitID,
    packageName: candidateInput.packageName,
    packageVersion: candidateInput.packageVersion,
    payload: candidatePayload({ candidate: valid.input, use: valid.use, inventory }),
  })
  return { gambits, inventory, candidate, run }
}

export async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gambit-delivery-")))
  writeSignalProject(root)
  for (const args of [
    ["init", "--quiet"],
    ["add", "package.json", "bun.lock", "src"],
  ]) {
    if (Bun.spawnSync(["git", "-C", root, ...args]).exitCode)
      throw new Error("Fixture git setup failed")
  }
  const repository = new TaskRepository(join(root, "data", "tasks.sqlite"), root)
  installRequiredDatabase(repository, { projectDirectory: root, projectID: "project", options: {} })
  const runner = new RunnerStore(repository)
  const projectKey = (
    await registerProject(repository, { directory: root, opencodeProjectID: "project" })
  ).key
  const denied = new Set<string>()
  const index = new ProjectIndex(
    root,
    join(root, "cache"),
    repository,
    async (path) => !denied.has(path),
  )
  cleanups.push(() => {
    index.close()
    repository.close()
    rmSync(root, { recursive: true, force: true })
  })
  const tools = new Map<string, RegisteredTool>()
  const assertions: string[] = []
  const ctx = {
    location: Schema.decodeUnknownSync(Location.Info)({
      directory: root,
      project: { id: "project", directory: root, canonical: root },
    }),
    permission: {
      assert: ({ action }: { action: string }) => {
        assertions.push(action)
        return denied.has(action) ? Effect.die(new Error("Permission denied")) : Effect.void
      },
    },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) =>
        Effect.sync(() => {
          fn({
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
  await Effect.runPromise(Effect.scoped(registerTaskTools(ctx, repository, index)))
  const { gambits, inventory, candidate, run } = await seedGambits(root, repository, projectKey)
  const taskAndAttempt = async (
    name = "worker",
    agent = "lazers-implementor",
    trialArm: "with" | "without" = "with",
    parentSession = "owner",
    workspaceMode: "shared" | "isolated" = "shared",
  ) => {
    const attemptID = crypto.randomUUID()
    // Choose an input in the requested deterministic partition. This is delivery
    // fixture setup, not outcome sampling or evidence of efficacy.
    let taskID = ""
    for (let partition = 0; partition < 100; partition++) {
      const submitted = await Effect.runPromise(
        tools.get("lz-submit-task")!.execute(
          {
            ...validProposal(),
            idempotencyKey: `${name}-${partition}`,
            objective: "Fix signal ownership for createSignal",
            constraints: [],
            exclusions: [],
            writeScope: ["src/main.ts"],
            context: [{ reference: "src/main.ts", revision: null }],
          },
          callContext("owner", "architect"),
        ),
      )
      taskID = (JSON.parse(String(submitted.content)) as { taskID: string }).taskID
      const assigned =
        Number.parseInt(
          fingerprint({
            project: projectKey,
            candidate: candidate.id,
            task: taskID,
            revision: 1,
          }).slice(0, 8),
          16,
        ) < 0x80000000
          ? "with"
          : "without"
      if (assigned === trialArm) break
      if (partition === 99) throw new Error("Could not prepare requested trial partition")
    }
    const { planID } = runner.submit(
      {
        requestID: `plan-${name}`,
        objective: "Delivery",
        baseCommit: "a".repeat(40),
        workspaceMode,
        nodes: [{ taskID, revision: 1 }],
        dependencies: [],
        integrationOrder: [taskID],
        verification: validProposal().verification,
        acceptance: validProposal().acceptance,
      },
      parentSession,
    )
    runner.move(planID, taskID, "READY")
    runner.move(planID, taskID, "DISPATCH")
    repository.atomic((db) =>
      db
        .query(
          `INSERT INTO runner_attempts
      (id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          attemptID,
          planID,
          taskID,
          1,
          name,
          `input-${name}`,
          root,
          "a".repeat(40),
          JSON.stringify({
            agent,
            model: { providerID: "exact", id: "worker", variant: "high" },
          }),
          "running",
          Date.now(),
        ),
    )
    return repository.read((db) =>
      db.query<AttemptRow, [string]>("SELECT * FROM runner_attempts WHERE id=?").get(attemptID)!,
    )
  }
  const fetch = (attempt: AttemptRow) =>
    Effect.runPromise(
      tools
        .get("lz-get-task")!
        .execute({ taskID: attempt.task_id }, callContext(attempt.session_id)),
    )
  return {
    root,
    repository,
    runner,
    index,
    projectKey,
    denied,
    assertions,
    tools,
    ctx,
    gambits,
    inventory,
    candidate,
    run,
    taskAndAttempt,
    fetch,
  }
}
