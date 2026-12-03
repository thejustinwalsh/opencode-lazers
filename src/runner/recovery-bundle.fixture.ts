import { afterEach } from "bun:test"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../storage.ts"
import { validProposal } from "../../test/proposal.ts"
import { git } from "./artifacts.ts"
import type { HostSession, RunnerHost } from "./host.ts"
import { OutcomeDelivery } from "./outcome-delivery.ts"
import type { ArchitectRoute } from "./architect-routing.ts"
import { RecoveryBundles } from "./recovery-bundle.ts"
import { RunnerStore } from "./store.ts"
import { RecoveryDetector } from "../recovery/detector.ts"
import { HandoffStore } from "../recovery/handoff/store.ts"

const cleanups: (() => void)[] = []
/** Call once per test file: removes what its fixtures created. */
export function useRecoveryFixtureCleanup() {
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  })
}

export const HOUR = 3_600_000

export function architect(id: string, archived = false): HostSession {
  return {
    id,
    projectID: "project",
    directory: "/",
    agent: "architect",
    archived,
    busy: false,
    model: { providerID: "openai", id: "subscription", variant: "high" },
    tokens: 0,
    tools: 0,
    cost: null,
    messages: [],
  }
}

export function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lazers-recovery-bundle-")))
  git(root, ["init", "--initial-branch=main"])
  writeFileSync(join(root, "seed.txt"), "baseline\n")
  git(root, ["add", "seed.txt"])
  git(root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "baseline",
  ])
  const base = git(root, ["rev-parse", "HEAD"])
  const repository = new TaskRepository(join(root, "data", "tasks.sqlite"), root)
  const store = new RunnerStore(repository)
  cleanups.push(() => {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  })
  const sessions = new Map<string, HostSession>([["architect-1", architect("architect-1")]])
  const sent: { sessionID: string; id: string; text: string }[] = []
  const host: Pick<RunnerHost, "session" | "notify"> & Partial<RunnerHost> = {
    session: async (id: string) => structuredClone(sessions.get(id) ?? null),
    notify: async (input: { sessionID: string; id: string; text: string }) => {
      sent.push(input)
    },
  }
  const clock = { at: Date.now() + 3 * HOUR }
  const validArchitect = (session: HostSession | null | undefined): session is HostSession =>
    Boolean(session && !session.archived && session.agent === "architect")
  let created = 0
  const ensureArchitectOwner = async (plan: { id: string; owner: string }) => {
    const id = `created-${++created}`
    sessions.set(id, architect(id))
    store.adoptPlanOwner(plan.id, plan.owner, id)
    return sessions.get(id)!
  }
  const reconciler = (owner: string) => {
    const bundles = new RecoveryBundles({
      store,
      host,
      directory: root,
      projectID: "project",
      owner,
      now: () => clock.at,
      validArchitect,
      ensureArchitectOwner,
    })
    const delivery = new OutcomeDelivery({
      now: () => clock.at,
      directory: root,
      ensureArchitectOwner,
      host: host as never,
      owner: owner as ReturnType<Crypto["randomUUID"]>,
      projectID: "project",
      reconcilePlan: async (
        _id: string,
        _fence: number,
        _label: string,
        run: () => Promise<void>,
      ) => {
        await run()
      },
      store,
      validArchitect,
      architectRoute: (session): ArchitectRoute =>
        session
          ? { action: "reuse", sessionID: session.id, reason: "warm" }
          : { action: "fresh", sessionID: null, reason: "missing" },
      architectRouteForPlan: async (_plan, session) => ({
        action: "reuse",
        sessionID: session.id,
        reason: "warm",
      }),
      createArchitectStream: async () => {
        throw new Error("Unexpected Architect stream creation in recovery fixture")
      },
      adoptArchitectOwner: () => {
        throw new Error("Unexpected Architect adoption in recovery fixture")
      },
      considerArchitectRenewal: async () => false,
      recordArchitectRoute: () => {},
    })
    return { bundles, delivery, owner, fence: store.claim(owner, clock.at)! }
  }
  let count = 0
  /** A plan with one task, put into the given recorded states. */
  const plan = (input: {
    state: string
    reason?: string | null
    node?: string
    nodeReason?: string | null
    owner?: string
    artifact?: string | null
  }) => {
    const n = ++count
    const proposal = validProposal()
    proposal.objective = `Task number ${n}.`
    proposal.writeScope = [`out${n}.txt`]
    proposal.verification = [{ id: "tests", command: "true", timeoutMs: 1000 }]
    const task = repository.insert({
      schemaVersion: 1,
      id: crypto.randomUUID(),
      revision: 1,
      status: "submitted",
      createdAt: new Date().toISOString(),
      provenance: {
        projectID: "project",
        projectDirectory: root,
        workspaceDirectory: root,
        sessionID: "architect-1",
        startingRevision: { kind: "git", commit: base },
      },
      proposal,
    })
    const submitted = store.submit(
      {
        requestID: `plan-${n}`,
        objective: `Plan number ${n}`,
        baseCommit: base,
        workspaceMode: "isolated",
        workerModel: { providerID: "openai", id: "test" },
        nodes: [{ taskID: task.id, revision: 1 }],
        dependencies: [],
        integrationOrder: [task.id],
        verification: [{ id: "combined", command: "true", timeoutMs: 1000 }],
        acceptance: [
          {
            id: "combined",
            assertion: "combined",
            evidence: [{ kind: "verification", verificationID: "combined" }],
          },
        ],
      },
      input.owner ?? "architect-1",
    )
    store.atomic((db) => {
      db.query("UPDATE runner_plans SET state=?,reason=?,artifact=? WHERE id=?").run(
        input.state,
        input.reason ?? null,
        input.artifact ?? null,
        submitted.planID,
      )
      if (input.node)
        db.query("UPDATE runner_nodes SET state=?,reason=? WHERE plan_id=?").run(
          input.node,
          input.nodeReason ?? null,
          submitted.planID,
        )
    })
    return { planID: submitted.planID, taskID: task.id }
  }
  /** A real recorded action `ago` ms before the fixture clock. */
  const touch = (planID: string, ago = 0, event = "RECONCILE_REQUESTED") =>
    store.atomic((db) =>
      db
        .query(
          "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,NULL,1,?,'{}',?)",
        )
        .run(planID, event, clock.at - ago),
    )
  const setState = (planID: string, state: string) =>
    store.atomic((db) => db.query("UPDATE runner_plans SET state=? WHERE id=?").run(state, planID))
  const outbox = () =>
    store.atomic((db) =>
      db
        .query<{ id: string; state: string; session_id: string; payload: string }, []>(
          "SELECT id,state,session_id,payload FROM runner_outbox WHERE json_extract(payload,'$.status')='recovery-bundle' ORDER BY rowid",
        )
        .all(),
    )
  return {
    root,
    base,
    host,
    store,
    sessions,
    sent,
    clock,
    reconciler,
    plan,
    touch,
    setState,
    outbox,
    repository,
  }
}

export async function collect(f: ReturnType<typeof fixture>) {
  return f.reconciler("scheduler").bundles.collect()
}

/** A running task with `rounds` verification rounds; from three on, one failed after 60M tokens. */
export function runningTask(f: ReturnType<typeof fixture>, rounds: number) {
  const { planID, taskID } = f.plan({ state: "running", node: "running" })
  const attemptID = crypto.randomUUID()
  f.store.atomic((db) => {
    db.query(
      `INSERT INTO runner_attempts(id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,base_commit,artifact,policy,state,started_at,token_count)
       VALUES(?,?,?,?,1,?,?,?,?,NULL,'{}','running',?,?)`,
    ).run(
      attemptID,
      planID,
      f.root,
      taskID,
      `worker-${attemptID}`,
      `m-${attemptID}`,
      f.root,
      f.base,
      Date.now(),
      rounds >= 3 ? 60_000_000 : 11_000_000,
    )
    for (let round = 0; round < rounds; round++)
      db.query(
        "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,'VERIFY','{}',?)",
      ).run(planID, taskID, f.clock.at - round)
    if (rounds >= 3)
      db.query(
        "INSERT INTO runner_transitions(plan_id,task_id,version,event,payload,created_at) VALUES(?,?,1,'REPAIR',?,?)",
      ).run(planID, taskID, JSON.stringify({ from: "verifying", to: "ready" }), f.clock.at)
  })
  f.sessions.set(`worker-${attemptID}`, {
    ...architect(`worker-${attemptID}`),
    agent: "worker",
    busy: true,
  })
  return { planID, taskID, attemptID }
}
export const detector = (f: ReturnType<typeof fixture>) =>
  new RecoveryDetector({
    store: f.store,
    handoff: new HandoffStore(f.repository),
    now: () => f.clock.at,
  })

export const ARCHITECT = {
  sessionID: "architect-1",
  agent: "architect",
  role: "architect",
} as const
