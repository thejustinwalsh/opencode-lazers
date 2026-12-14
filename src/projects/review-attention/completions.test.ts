import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import { installExtensions } from "../../storage/installation/contract.ts"
import { RunnerStore } from "../../runner/store.ts"
import { validProposal } from "../../../test/proposal.ts"
import {
  installPrDelivery,
  PrDeliveryStore,
  type PrDeliveryObservation,
} from "../../runner/pr-delivery/store.ts"
import {
  acceptAutoMergeSubmission,
  recordAutoMergeAttempt,
  type AutoMergeSubmission,
} from "../../runner/pr-delivery/auto-merge-attention.ts"
import { Projects } from "../contract.ts"
import { projectsOperations } from "../rpc.ts"
import {
  notifyReviewAttention,
  reviewAttentionNotice,
  type ReviewAttentionAction as CompletionAction,
} from "../review-attention.tsx"
import type { ReviewAttentionCandidate } from "./candidates.ts"
import { queryReviewAttention, type CompletionCursorRow } from "./completions.ts"
import { createReviewAttentionPoller, type ReviewAttentionTimerDriver } from "./poller.ts"
import { completionToastInstallation } from "./server.ts"

const repositoryName = "github.com/acme/project"
const pullRequestURL = "https://github.com/acme/project/pull/8"
const projectDirectory = "/project"
const actionID = "ledger-action"
const owner = "closed-owning-architect"

type Ledger = {
  repository: TaskRepository
  delivery: PrDeliveryStore
  submission: AutoMergeSubmission
  targetID: string
  taskID: string
  head: string
  base: string
  cleanup(): void
}

/**
 * A real task database with the parent's auto-merge ledger installed, mirroring the delivery
 * fixture in `src/runner/pr-delivery/auto-merge-attention.test.ts`. The completion row is written
 * by the production confirm-on-observation path, so these tests consume the exact payload shape.
 */
function ledgerFixture(attentionInstalled = true): Ledger {
  const root = mkdtempSync(join(tmpdir(), "lazers-completions-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), projectDirectory)
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
  const head = "d".repeat(40)
  const base = "e".repeat(40)
  const registered = "2026-01-01T00:00:00.000Z"
  repository.atomic((db) => {
    db.query("INSERT INTO lazers_projects(key,created_at,code,name) VALUES(?,?,?,?)").run(
      `path:${projectDirectory}`,
      registered,
      "PRJ1",
      "project",
    )
    db.query("INSERT INTO lazers_project_paths(path,key,last_seen_at) VALUES(?,?,?)").run(
      projectDirectory,
      `path:${projectDirectory}`,
      registered,
    )
  })
  installPrDelivery(repository)
  if (attentionInstalled) installExtensions(repository, [completionToastInstallation])
  repository.atomic((db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS code_review_integration_targets(
        project_directory TEXT NOT NULL,target_id TEXT NOT NULL,project_id TEXT NOT NULL,
        branch TEXT NOT NULL,base_branch TEXT NOT NULL,base_revision TEXT NOT NULL,
        remote_name TEXT,repository TEXT,landing_task_id TEXT,merge_policy TEXT,stack_policy TEXT,
        review_policy_json TEXT,pull_request_json TEXT,observed_head TEXT NOT NULL,
        created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
        PRIMARY KEY(project_directory,target_id));
      CREATE TABLE IF NOT EXISTS code_review_integration_target_tasks(
        project_directory TEXT,target_id TEXT,task_id TEXT,ordinal INTEGER
      );`)
    db.query(
      `INSERT INTO code_review_integration_targets(
         project_directory,target_id,project_id,branch,base_branch,base_revision,remote_name,
         repository,landing_task_id,merge_policy,stack_policy,review_policy_json,pull_request_json,
         observed_head,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      projectDirectory,
      targetID,
      "project",
      "feat/standalone",
      "main",
      base,
      "github",
      repositoryName,
      taskID,
      "auto",
      "independent",
      null,
      JSON.stringify({ id: "PR_8", number: 8, url: pullRequestURL, title: null }),
      head,
      1,
      1,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
      projectDirectory,
      targetID,
      taskID,
      0,
    )
    db.query(
      "INSERT INTO runner_pr_review_watches(project_directory,target_id,snapshot) VALUES(?,?,?)",
    ).run(
      projectDirectory,
      targetID,
      JSON.stringify({
        state: "mergeReady",
        head,
        base: "main",
        baseRevision: base,
        observedAt: 1,
        openedAt: 1,
        brief: "ready",
        actionID,
        actionKey: JSON.stringify([head, base, "mergeReady", null]),
        acknowledged: {},
        items: {},
        reviewers: [],
      }),
    )
  })
  const delivery = new PrDeliveryStore(repository)
  delivery.bind({
    projectDirectory,
    taskID,
    targetID,
    remote: "github",
    repository: repositoryName,
    pullRequestID: "PR_8",
    pullRequestNumber: 8,
    pullRequestURL,
    branch: "feat/standalone",
    baseBranch: "main",
    baseRevision: base,
    reviewedHead: head,
  })
  const submission: AutoMergeSubmission = {
    actionID,
    taskID,
    targetID,
    repository: repositoryName,
    pullRequestNumber: 8,
    head,
  }
  return {
    repository,
    delivery,
    submission,
    targetID,
    taskID,
    head,
    base,
    cleanup: () => {
      repository.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function placeCompletionTask(f: Pick<Ledger, "repository" | "taskID" | "base">, architect = owner) {
  const proposal = validProposal()
  f.repository.insert({
    schemaVersion: 1,
    id: f.taskID,
    revision: 1,
    status: "submitted",
    createdAt: new Date().toISOString(),
    provenance: {
      projectID: "project",
      projectDirectory,
      workspaceDirectory: projectDirectory,
      sessionID: "original-submitter",
      startingRevision: { kind: "git", commit: f.base },
    },
    proposal,
  })
  new RunnerStore(f.repository).submit(
    {
      requestID: `completion-plan:${f.taskID}`,
      title: "Completion owner",
      objective: "Land the confirmed merge",
      draft: true,
      baseCommit: f.base,
      workspaceMode: "isolated",
      nodes: [{ taskID: f.taskID, revision: 1 }],
      dependencies: [],
      integrationOrder: [f.taskID],
      verification: proposal.verification,
      acceptance: proposal.acceptance,
    },
    architect,
  )
}

function mergedObservation(f: Ledger): PrDeliveryObservation {
  const mergeCommit = "f".repeat(40)
  return {
    repository: repositoryName,
    pullRequestNumber: 8,
    pullRequestURL,
    branch: "feat/standalone",
    head: f.head,
    base: "main",
    baseRevision: f.base,
    state: "MERGED",
    draft: false,
    mergedAt: "2026-12-08T15:00:00Z",
    mergeCommit,
    containment: {
      status: "checked",
      contained: true,
      compareStatus: "ahead",
      aheadBy: 1,
      behindBy: 0,
      mergeCommit,
      defaultBranch: "main",
      destinationBranch: "main",
    },
    authoritative: true,
    stackStatus: "standalone",
  }
}

/** Records a proven immediate mutation, then observes GitHub's merged state. */
function confirmLazersMerge(f: Ledger): void {
  expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(true)
  expect(acceptAutoMergeSubmission(f.repository, f.submission, "merge")).toBe(true)
  expect(f.delivery.observe(projectDirectory, f.targetID, mergedObservation(f)).state).toBe(
    "merged",
  )
}

function completionRows(f: Ledger): number {
  return f.repository.read(
    (db) =>
      db
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM runner_pr_auto_merge_completions WHERE project_directory=?",
        )
        .get(projectDirectory)!.count,
  )
}

type Harness = {
  candidate: ReviewAttentionCandidate
  notified: CompletionAction[]
  createPoller(timers: ReviewAttentionTimerDriver): ReturnType<typeof createReviewAttentionPoller>
  cursors(): CompletionCursorRow[]
  raised(): string[]
}

/**
 * Drives the real `queryReviewAttention` against the real `projectsOperations.reviewAttention`,
 * with durable seen IDs and completion cursors held in plain arrays that survive a "restart"
 * (a fresh poller over the same arrays), exactly like the plugin's storage store.
 */
function harness(
  f: Ledger,
  deliver?: (action: CompletionAction, signal: AbortSignal) => Promise<void>,
): Harness {
  let raised: string[] = []
  let cursorRows: CompletionCursorRow[] = []
  const operations = projectsOperations(f.repository, {
    sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
    loaded: () => [projectDirectory],
  })
  const candidate: ReviewAttentionCandidate = {
    server: "local",
    project: projectDirectory,
    sessionID: "session-1",
    location: { directory: projectDirectory },
  }
  const notified: CompletionAction[] = []
  return {
    candidate,
    notified,
    createPoller: (timers) =>
      createReviewAttentionPoller<CompletionAction>({
        signal: new AbortController().signal,
        timers,
        readSeen: () => raised,
        rememberSeen: (ids) => {
          raised = [...ids]
        },
        usesSeen: (action) => action.kind !== "autoMergeCompleted",
        query: (cand, signal) =>
          queryReviewAttention({
            candidate: cand,
            fetchReviewAttention: (input) =>
              operations.reviewAttention(
                input.sessionID,
                input.completionCursor,
                input.completionSweep,
              ),
            readCursor: (key) => cursorRows.find((row) => row.key === key),
            writeSweep: (key, _previous, sweep) => {
              cursorRows = [
                ...cursorRows.filter((row) => row.key !== key),
                { key, sequence: 0, sweep },
              ]
            },
            signal,
          }),
        notify: async (action, cand, signal) => {
          if (deliver) await deliver(action, signal)
          else if (action.kind === "autoMergeCompleted")
            await operations.acknowledgeCompletionAttention(
              { ...action, sessionID: cand.sessionID },
              signal,
            )
          notified.push(action)
        },
      }),
    cursors: () => cursorRows,
    raised: () => raised,
  }
}

function fakeTimers() {
  type Entry = { callback: () => void; cancelled: boolean; fired: boolean }
  const entries: Entry[] = []
  const driver: ReviewAttentionTimerDriver = {
    setTimeout(callback) {
      const entry = { callback, cancelled: false, fired: false }
      entries.push(entry)
      return entry
    },
    clearTimeout(handle) {
      ;(handle as Entry).cancelled = true
    },
  }
  return {
    driver,
    async fireNext() {
      const entry = entries.find((candidate) => !candidate.cancelled && !candidate.fired)
      if (!entry) return
      entry.fired = true
      entry.callback()
      await settle()
    },
  }
}

async function settle() {
  for (let index = 0; index < 128; index++) await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function completionsNotified(h: Harness): CompletionAction[] {
  return h.notified.filter((action) => action.kind === "autoMergeCompleted")
}

// --- prepareCompletions cursor rule -----------------------------------------------------------

function completionAction(id: string): CompletionAction {
  return {
    id,
    projectDirectory,
    targetID: "target-1",
    taskID: "task-1",
    pullRequestNumber: 8,
    pullRequestURL,
    kind: "autoMergeCompleted",
    brief: `GitHub confirmed the automatic merge of PR #8.`,
  }
}

// --- the completion notice --------------------------------------------------------------------

test("a completion notice references the PR and describes the completed merge", () => {
  const action = completionAction("auto-merge-completed:ledger-action:target-1:head")
  const notice = reviewAttentionNotice(action)
  expect(notice.title).toBe("PR #8 merged automatically")
  expect(notice.description).toContain("GitHub confirmed the automatic merge of PR #8.")
  expect(notice.description).toContain("completed merge")
})

function completionOperations(repository: TaskRepository) {
  return projectsOperations(repository, {
    loaded: () => [projectDirectory],
    sessionOf: async (id) =>
      [owner, "poller-a", "poller-b"].includes(id)
        ? { id, agent: id === owner ? "architect" : "build", archived: false }
        : null,
  })
}

function completionInput(f: Ledger, sessionID: string) {
  return {
    id: `auto-merge-completed:${actionID}:${f.targetID}:${f.head}`,
    projectDirectory,
    taskID: f.taskID,
    targetID: f.targetID,
    sessionID,
  }
}

test("two polling sessions notify the closed task owner and share one committed toast", async () => {
  const f = ledgerFixture()
  const operations = completionOperations(f.repository)
  const notifications = new Map<string, unknown>()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let contenders = 0
  const makeWindow = (sessionID: string) => {
    const toasts: unknown[] = []
    const input = completionInput(f, sessionID)
    return {
      toasts,
      notify: () =>
        notifyReviewAttention(
          {
            toast: {
              show(value) {
                toasts.push(value)
                return { dismiss() {} }
              },
            },
            attention: {
              async notify(value) {
                expect(value.session).toEqual({ server: "sidecar", id: owner })
                const id = value.id!
                if (!notifications.has(id)) notifications.set(id, value)
                if (++contenders === 2) entered.resolve()
                await release.promise
                return { notification: false, sound: false }
              },
            },
          },
          { ...completionAction(input.id), ...input },
          { server: "sidecar", sessionID },
          {
            resolveSession: () => operations.completionAttentionSession(input),
            acknowledge: () => operations.acknowledgeCompletionAttention(input),
            claimToast: () => operations.claimCompletionToast(input),
          },
        ),
    }
  }
  try {
    confirmLazersMerge(f)
    const a = makeWindow("poller-a")
    const b = makeWindow("poller-b")
    const h = harness(f, a.notify)
    const poller = h.createPoller(fakeTimers().driver)
    poller.observe([h.candidate])
    await settle()
    poller.stop()
    expect(h.raised()).toEqual([])
    expect(h.cursors()).toEqual([])
    expect(notifications.size).toBe(0)
    placeCompletionTask(f)

    const inFlight = Promise.all([a.notify(), b.notify()])
    await Promise.race([entered.promise, inFlight])
    release.resolve()
    await inFlight
    expect([...a.toasts, ...b.toasts]).toEqual([
      expect.objectContaining({ title: "PR #8 merged automatically", persistent: true }),
    ])
    expect([...notifications.values()]).toEqual([
      {
        id: `lazers-review-attention:${completionInput(f, "poller-a").id}`,
        title: "PR #8 merged automatically",
        message:
          "GitHub confirmed the automatic merge of PR #8. Open the task to inspect the completed merge.",
        variant: "default",
        session: { server: "sidecar", id: owner },
      },
    ])
  } finally {
    release.resolve()
    f.cleanup()
  }
})

test("a failed commit grants no toast; reopen can claim once per real completion", async () => {
  const f = ledgerFixture()
  const input = completionInput(f, "poller-a")
  try {
    confirmLazersMerge(f)
    f.repository.atomic((db) =>
      db.exec(`
        CREATE TABLE test_parent (id INTEGER PRIMARY KEY);
        CREATE TABLE test_child (
          id INTEGER REFERENCES test_parent(id) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TRIGGER fail_toast_commit AFTER INSERT ON project_completion_toast_claims
        BEGIN INSERT INTO test_child VALUES(1); END;
      `),
    )
    await expect(completionOperations(f.repository).claimCompletionToast(input)).rejects.toThrow(
      "FOREIGN KEY constraint failed",
    )
    f.repository.close()
    f.repository.atomic((db) => db.exec("DROP TRIGGER fail_toast_commit"))
    const operations = completionOperations(f.repository)
    expect(await operations.claimCompletionToast({ ...input, taskID: "other-task" })).toBe(false)
    expect(await operations.claimCompletionToast({ ...input, projectDirectory: "/other" })).toBe(
      false,
    )
    expect(await operations.claimCompletionToast({ ...input, sessionID: "foreign" })).toBe(false)
    expect(await operations.claimCompletionToast(input)).toBe(true)
    f.repository.close()
    expect(await completionOperations(f.repository).claimCompletionToast(input)).toBe(false)

    const distinct = { ...input, id: "different-completion" }
    expect(await operations.claimCompletionToast(distinct)).toBe(false)
    f.repository.atomic((db) =>
      db
        .query(
          "INSERT INTO runner_pr_auto_merge_completions(project_directory,action_id,action_json,created_at) VALUES(?,?,?,1)",
        )
        .run(
          projectDirectory,
          distinct.id,
          JSON.stringify({
            ...completionAction(distinct.id),
            targetID: distinct.targetID,
            taskID: distinct.taskID,
          }),
        ),
    )
    expect(await operations.claimCompletionToast(distinct)).toBe(true)
  } finally {
    f.cleanup()
  }
})

// --- the acceptance flows, end to end over the real ledger ------------------------------------

test("one-confirmation-per-merge: a confirmed LAZERS merge confirms exactly once across repeated polls", async () => {
  const f = ledgerFixture()
  try {
    confirmLazersMerge(f)
    expect(completionRows(f)).toBe(1)
    const h = harness(f)
    const timers = fakeTimers()
    const poller = h.createPoller(timers.driver)
    poller.observe([h.candidate])
    await settle()
    expect(completionsNotified(h)).toHaveLength(1)
    // The confirmation is tied to the owning task and references the PR.
    expect(completionsNotified(h)[0]).toMatchObject({
      taskID: f.taskID,
      pullRequestNumber: 8,
      pullRequestURL,
      kind: "autoMergeCompleted",
    })
    // Repeated polls never raise a second confirmation for the same merge.
    await timers.fireNext()
    await timers.fireNext()
    expect(completionsNotified(h)).toHaveLength(1)
    poller.stop()
  } finally {
    f.cleanup()
  }
})

test("no-false-attribution: a merge with no LAZERS submission records no completion and confirms nothing", async () => {
  const f = ledgerFixture()
  try {
    // Observe the merge without ever recording a LAZERS submission.
    expect(f.delivery.observe(projectDirectory, f.targetID, mergedObservation(f)).state).toBe(
      "merged",
    )
    expect(completionRows(f)).toBe(0)
    const h = harness(f)
    const poller = h.createPoller(fakeTimers().driver)
    poller.observe([h.candidate])
    await settle()
    expect(completionsNotified(h)).toHaveLength(0)
    poller.stop()
  } finally {
    f.cleanup()
  }
})

test("review attention skips a full page of corrupt live actions and advances the completion cursor", async () => {
  const f = ledgerFixture()
  try {
    confirmLazersMerge(f)
    const ordinary = {
      ...completionAction("review-ready"),
      targetID: f.targetID,
      taskID: f.taskID,
      kind: "humanReviewReady" as const,
      brief: "Ready for human review.",
    }
    const completion = completionAction("corrupt-completion")
    const lastSequence = f.repository.atomic((db) => {
      const insertAction = db.query(
        `INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json)
         VALUES(?,?,?,?)`,
      )
      // These rows pass the SQL eligibility rules but must not fill the live-action page.
      for (let i = 0; i < 100; i++) {
        const id = `invalid-url-${i}`
        const targetID = `other-target-${i}`
        insertAction.run(
          id,
          projectDirectory,
          targetID,
          JSON.stringify({ ...ordinary, id, targetID, pullRequestURL: "not a URL" }),
        )
      }
      insertAction.run(
        ordinary.id,
        projectDirectory,
        ordinary.targetID,
        JSON.stringify({ ...ordinary, head: f.head }),
      )
      insertAction.run("corrupt-action", projectDirectory, "corrupt-target", "{not json")
      const insertCompletion = db.query<{ sequence: number }, [string, string, string, number]>(
        `INSERT INTO runner_pr_auto_merge_completions(
           project_directory,action_id,action_json,created_at)
         VALUES(?,?,?,?) RETURNING sequence`,
      )
      insertCompletion.get(
        projectDirectory,
        "invalid-number",
        JSON.stringify({ ...completion, pullRequestNumber: 0 }),
        2,
      )
      insertCompletion.get(
        projectDirectory,
        "empty-brief",
        JSON.stringify({ ...completion, brief: "" }),
        3,
      )
      insertCompletion.get(projectDirectory, "invalid-json", "{not json", 4)
      insertCompletion.get(
        projectDirectory,
        "mismatched-id",
        JSON.stringify({
          ...ordinary,
          id: `auto-merge-completed:${actionID}:${f.targetID}:${f.head}`,
          kind: "autoMergeCompleted",
          pullRequestNumber: 999,
        }),
        5,
      )
      return insertCompletion.get(projectDirectory, "null-json", "null", 5)!.sequence
    })
    const operations = projectsOperations(f.repository, {
      sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
      loaded: () => [projectDirectory],
    })
    const output = Projects.methods.reviewAttention.output
    const view = output.parse(await operations.reviewAttention("session-1", 0))
    expect(view.ok).toBe(true)
    if (!view.ok) return
    expect(view.actions).toEqual([ordinary])
    expect(view.autoMergeCompletions.items.map((item) => item.action)).toEqual([
      {
        ...completionAction(`auto-merge-completed:${actionID}:${f.targetID}:${f.head}`),
        targetID: f.targetID,
        taskID: f.taskID,
      },
    ])
    expect(view.autoMergeCompletions.nextCursor).toBe(lastSequence)
    const swept = output.parse(
      await operations.reviewAttention("session-1", 0, { after: 0, through: null }),
    )
    expect(swept.ok && swept.autoMergeCompletions.items).toEqual(view.autoMergeCompletions.items)
    expect(output.parse(await operations.reviewAttention("session-1", lastSequence))).toEqual({
      ok: true,
      actions: [ordinary],
      autoMergeCompletions: { items: [], nextCursor: null },
    })
  } finally {
    f.cleanup()
  }
})

test("a corrupt auto-merge watch cannot block review attention", async () => {
  const f = ledgerFixture()
  try {
    const mergeReady = {
      ...completionAction("merge-ready"),
      targetID: f.targetID,
      taskID: f.taskID,
      kind: "mergeReady" as const,
      brief: "Ready to merge.",
    }
    const setWatch = (snapshot: string) =>
      f.repository.atomic((db) =>
        db
          .query(
            "UPDATE runner_pr_review_watches SET snapshot=? WHERE project_directory=? AND target_id=?",
          )
          .run(snapshot, projectDirectory, f.targetID),
      )
    f.repository.atomic((db) =>
      db
        .query(
          `INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json)
           VALUES(?,?,?,?)`,
        )
        .run(mergeReady.id, projectDirectory, f.targetID, JSON.stringify(mergeReady)),
    )
    const operations = projectsOperations(f.repository, {
      sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
      loaded: () => [projectDirectory],
    })
    const read = async () =>
      Projects.methods.reviewAttention.output.parse(
        await operations.reviewAttention("session-1", 0),
      )
    setWatch('{"autoMergeAllowed":true}')
    expect(await read()).toMatchObject({ ok: true, actions: [] })
    setWatch("{not json")
    expect(await read()).toMatchObject({ ok: true, actions: [mergeReady] })
  } finally {
    f.cleanup()
  }
})

test("restart-durability: a restart between submission and observation still confirms exactly once", async () => {
  const f = ledgerFixture()
  try {
    // The runtime submitted and observed the merge; the completion is durable in the database.
    confirmLazersMerge(f)
    expect(completionRows(f)).toBe(1)
    const h = harness(f)
    // The GUI restarts before it ever observed the completion: durable state is empty.
    const afterRestart = h.createPoller(fakeTimers().driver)
    afterRestart.observe([h.candidate])
    await settle()
    expect(completionsNotified(h)).toHaveLength(1)
    afterRestart.stop()
    // A second restart must not re-deliver the confirmation.
    const secondRestart = h.createPoller(fakeTimers().driver)
    secondRestart.observe([h.candidate])
    await settle()
    expect(completionsNotified(h)).toHaveLength(1)
    secondRestart.stop()
    expect(h.raised()).toEqual([])
  } finally {
    f.cleanup()
  }
})

test("an archived owner cannot stall later pages; only pending attention recovers after reopen", async () => {
  const f = ledgerFixture(false)
  const liveOwner = "live-owning-architect"
  const live = { ...f, taskID: crypto.randomUUID(), targetID: crypto.randomUUID() }
  const firstID = completionInput(f, "poller-a").id
  const attempts: string[] = []
  const acknowledgements: string[] = []
  const toasts: string[] = []
  const ordinary = { ...completionAction("live-review"), kind: "humanReviewReady" as const }
  let archived = true
  let fail = true
  let stopOnRetry: (() => void) | undefined
  const operations = projectsOperations(f.repository, {
    loaded: () => [projectDirectory],
    sessionOf: async (id) => ({ id, agent: "architect", archived: id === owner && archived }),
  })
  const deliver = (action: CompletionAction, signal: AbortSignal) => {
    const input = { ...action, sessionID: "poller-a" }
    return notifyReviewAttention(
      {
        toast: {
          show() {
            toasts.push(action.id)
            return { dismiss() {} }
          },
        },
        attention: {
          async notify(value) {
            attempts.push(action.id)
            if (action.kind === "autoMergeCompleted")
              expect(value.session?.id).toBe(action.id === firstID ? owner : liveOwner)
            if (action.id === "completion-2" && fail) {
              fail = false
              throw new Error("attention did not settle")
            }
            if (action.id === "completion-2") stopOnRetry?.()
            return { notification: false, sound: false }
          },
        },
      },
      action,
      { server: "local", sessionID: input.sessionID },
      {
        signal,
        resolveSession: () => operations.completionAttentionSession(input),
        acknowledge: () => {
          acknowledgements.push(action.id)
          return operations.acknowledgeCompletionAttention(input, signal)
        },
        claimToast: () => operations.claimCompletionToast(input),
      },
    )
  }
  try {
    confirmLazersMerge(f)
    // A pre-existing completion must enter the pending projection when the module installs.
    installExtensions(f.repository, [completionToastInstallation])
    placeCompletionTask(f)
    placeCompletionTask(live, liveOwner)
    f.repository.atomic((db) => {
      db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,0)").run(
        projectDirectory,
        live.targetID,
        live.taskID,
      )
      db.query(
        "INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json) VALUES(?,?,?,?)",
      ).run(ordinary.id, projectDirectory, f.targetID, JSON.stringify(ordinary))
      const insert = db.query(`INSERT INTO runner_pr_auto_merge_completions(
        project_directory,action_id,action_json,created_at) VALUES(?,?,?,1)`)
      for (let row = 2; row <= 101; row++) {
        const id = `completion-${row}`
        insert.run(
          projectDirectory,
          id,
          JSON.stringify({
            ...completionAction(id),
            taskID: live.taskID,
            targetID: live.targetID,
          }),
        )
      }
    })
    const h = harness(f, deliver)
    const timers = fakeTimers()
    const first = h.createPoller(timers.driver)
    first.observe([h.candidate])
    await settle()
    expect(h.cursors()[0]?.sweep).toEqual({ after: 100, through: 101 })
    expect(acknowledgements).toHaveLength(98)
    expect(attempts).toContain(ordinary.id)
    expect(attempts).not.toContain(firstID)
    expect(attempts).not.toContain("completion-101")
    await timers.fireNext()
    expect(attempts.at(-1)).toBe("completion-101")
    expect(acknowledgements.at(-1)).toBe("completion-101")
    expect(toasts.at(-1)).toBe("completion-101")
    stopOnRetry = first.stop
    await timers.fireNext()
    expect(attempts.at(-1)).toBe("completion-2")
    expect(acknowledgements).not.toContain("completion-2")
    expect(toasts).not.toContain("completion-2")

    f.repository.close()
    installExtensions(f.repository, [completionToastInstallation])
    archived = false
    stopOnRetry = undefined
    // Use a new renderer store too: only the server knows which notices were acknowledged.
    const reopened = harness(f, deliver)
    const reopenedTimers = fakeTimers()
    const restarted = reopened.createPoller(reopenedTimers.driver)
    restarted.observe([reopened.candidate])
    await settle()
    expect(completionsNotified(reopened).map((action) => action.id)).toEqual([
      firstID,
      "completion-2",
    ])
    expect(acknowledgements.slice(99)).toEqual([firstID, "completion-2"])
    await reopenedTimers.fireNext()
    restarted.stop()
    expect(acknowledgements).toHaveLength(101)
    expect(toasts.filter((id) => id !== ordinary.id)).toEqual(acknowledgements)
  } finally {
    f.cleanup()
  }
})
