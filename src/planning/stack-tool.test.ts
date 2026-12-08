import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../storage.ts"
import { installStackWatchSchema, StackWatchStore } from "../runner/stack-watch/store.ts"
import { StackWatchService } from "../runner/stack-watch/service.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { installPublication } from "../runner/publication/store.ts"
import { StackControls, StackControlInput, selectedStackMembers } from "./stack-tool.ts"
import { createStackReviewGate } from "./stack-review-gate.ts"
import { installPrDelivery, PrDeliveryStore } from "../runner/pr-delivery/store.ts"
import { PrDeliveryService } from "../runner/pr-delivery/service.ts"
import {
  observeStack,
  type StackSnapshot,
  type StackHostCommand,
} from "../runner/stack-watch/host.ts"

const snapshot: StackSnapshot = {
  repository: "github.com/example/project",
  stackNumber: 4,
  trunk: "main",
  members: [
    {
      number: 41,
      url: "https://github.com/example/project/pull/41",
      state: "OPEN",
      draft: false,
      base: "main",
      branch: "feat/base",
      head: "1".repeat(40),
      mergedAt: null,
    },
    {
      number: 42,
      url: "https://github.com/example/project/pull/42",
      state: "OPEN",
      draft: false,
      base: "feat/base",
      branch: "feat/consumer",
      head: "2".repeat(40),
      mergedAt: null,
    },
    {
      number: 43,
      url: "https://github.com/example/project/pull/43",
      state: "OPEN",
      draft: false,
      base: "feat/consumer",
      branch: "feat/ui",
      head: "3".repeat(40),
      mergedAt: null,
    },
  ],
}

test("stack controls accept inspection, prefix and explicitly authorized merge inputs", () => {
  expect(StackControlInput.parse({ action: "inspect", taskID: crypto.randomUUID() })).toMatchObject(
    {
      action: "inspect",
    },
  )
  expect(
    StackControlInput.parse({
      action: "acknowledge-feedback",
      taskID: crypto.randomUUID(),
      actionID: "review-action-1",
      responses: [
        {
          itemID: "inline/10",
          outcome: "fix",
          replyURL: "https://github.com/acme/review/pull/73#discussion_r11",
        },
      ],
    }),
  ).toMatchObject({ action: "acknowledge-feedback", actionID: "review-action-1" })
  expect(() =>
    StackControlInput.parse({
      action: "acknowledge-feedback",
      taskID: crypto.randomUUID(),
      actionID: "review-action-1",
      disposition: "fixed",
    }),
  ).toThrow()
  expect(
    StackControlInput.parse({
      action: "merge",
      taskID: crypto.randomUUID(),
      mergeMethod: "squash",
      authorized: true,
    }),
  ).toMatchObject({ action: "merge", authorized: true })
  expect(() =>
    StackControlInput.parse({
      action: "merge",
      taskID: crypto.randomUUID(),
      mergeMethod: "merge",
      authorized: false,
    }),
  ).toThrow()
  expect(
    StackControlInput.parse({
      action: "hold",
      taskID: crypto.randomUUID(),
      reason: "Wait for review",
    }),
  ).toMatchObject({ action: "hold", reason: "Wait for review" })
  expect(
    StackControlInput.parse({ action: "heal", taskID: crypto.randomUUID(), authorized: true }),
  ).toMatchObject({ action: "heal", authorized: true })
  expect(
    StackControlInput.parse({
      action: "replan",
      taskID: crypto.randomUUID(),
      authorized: true,
      reviewedHead: "a".repeat(40),
      baseBranch: "main",
      baseRevision: "b".repeat(40),
    }),
  ).toMatchObject({ action: "replan", authorized: true })
})

test("a prefix selects every lower layer through the requested PR", () => {
  expect(selectedStackMembers(snapshot, { kind: "prefix", through: 42 })).toEqual([41, 42])
  expect(selectedStackMembers(snapshot, { kind: "whole" })).toEqual([41, 42, 43])
  expect(() => selectedStackMembers(snapshot, { kind: "prefix", through: 99 })).toThrow(
    "Choose an open upper PR",
  )
})

test("a prefix can continue above a merged lower layer but not a closed upper layer", () => {
  const merged = { ...snapshot, members: snapshot.members.map((member) => ({ ...member })) }
  merged.members[0]!.state = "MERGED"
  expect(selectedStackMembers(merged, { kind: "prefix", through: 42 })).toEqual([41, 42])
  merged.members[1]!.state = "CLOSED"
  expect(() => selectedStackMembers(merged, { kind: "prefix", through: 42 })).toThrow(
    "prefix cannot contain a closed",
  )
})

const integrationPaths: string[] = []
const integrationRepositories: TaskRepository[] = []

function stackControlFixture() {
  const root = mkdtempSync(join(tmpdir(), "lazers-stack-controls-"))
  integrationPaths.push(root)
  const repository = new TaskRepository(join(root, "tasks.sqlite"), "/project")
  installPublication(repository)
  repository.installSchema(
    "runner-stack-watch-test",
    2,
    ["runner_stack_watches", "runner_stack_watch_members"],
    installStackWatchSchema,
  )
  new CodeReviewIntegrationTargetStore(repository)
  const targets = [
    [
      "21111111-1111-4111-8111-111111111111",
      "11111111-1111-4111-8111-111111111111",
      101,
      "feat/101",
      "1",
    ],
    [
      "32222222-2222-4222-8222-222222222222",
      "22222222-2222-4222-8222-222222222222",
      102,
      "feat/102",
      "2",
    ],
    [
      "43333333-3333-4333-8333-333333333333",
      "33333333-3333-4333-8333-333333333333",
      104,
      "feat/104",
      "4",
    ],
  ] as const
  repository.atomic((db) => {
    const insert = db.query(
      `INSERT INTO code_review_integration_targets(
        project_directory,target_id,project_id,branch,base_branch,base_revision,remote_name,
        repository,landing_task_id,merge_policy,stack_policy,pull_request_json,observed_head,
        created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    for (const [taskID, targetID, number, branch, head] of targets) {
      const headOID = head.repeat(40)
      insert.run(
        "/project",
        targetID,
        "project",
        branch,
        "main",
        "a".repeat(40),
        "github",
        "github.com/acme/project",
        taskID,
        "manual",
        "independent",
        JSON.stringify({
          id: `pr-${number}`,
          number,
          url: `https://github.com/acme/project/pull/${number}`,
          title: `PR ${number}`,
        }),
        headOID,
        0,
        0,
      )
      db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
        "/project",
        targetID,
        taskID,
        0,
      )
    }
  })
  integrationRepositories.push(repository)
  const watches = new StackWatchStore(repository)
  for (const [taskID, targetID, number] of targets)
    watches.enroll({
      projectDirectory: "/project",
      taskID,
      targetID,
      pullRequestNumber: number,
      remote: "github",
      repository: "github.com/acme/project",
      stackNumber: 7,
    })
  return { repository, targets, root }
}

function remoteStack(mergedThrough: number, top: number) {
  const members = Array.from({ length: top - 100 }, (_, index) => 101 + index).map((number) => {
    const head = String(number - 100).repeat(40)
    return {
      number,
      state: number <= mergedThrough ? "closed" : "open",
      draft: false,
      merged_at: number <= mergedThrough ? "2026-12-05T01:00:00Z" : null,
      base: {
        ref: number === 101 || number === mergedThrough + 1 ? "main" : `feat/${number - 1}`,
        repo: { url: "https://api.github.com/repos/acme/project" },
      },
      head: {
        ref: `feat/${number}`,
        sha: head,
        repo: { url: "https://api.github.com/repos/acme/project" },
      },
    }
  })
  return JSON.stringify({
    number: 7,
    base: { ref: "main", sha: "a".repeat(40) },
    pull_requests: members,
  })
}

function remoteStackDiscovery(mergedThrough: number, top: number) {
  return JSON.stringify([JSON.parse(remoteStack(mergedThrough, top))])
}

function readyStackReviews(
  repository: TaskRepository,
  targets: readonly (readonly [string, string, number, string, string])[],
  mergePolicy: "auto" | "manual",
): { actionID: string; targetID: string } {
  const top = targets[1]!
  repository.atomic((db) => {
    const update = db.query(
      "UPDATE code_review_integration_targets SET merge_policy=? WHERE target_id=?",
    )
    const insertWatch = db.query(
      "INSERT INTO runner_pr_review_watches(project_directory,target_id,snapshot) VALUES(?,?,?)",
    )
    const insertAction = db.query(
      "INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json,due_at) VALUES(?,?,?,?,?)",
    )
    for (const [taskID, targetID, number, , digit] of targets.slice(0, 2)) {
      const actionID = `stack-action-${number}`
      const head = digit.repeat(40)
      const base = number === 101 ? "main" : "feat/101"
      const pullRequestURL = `https://github.com/acme/project/pull/${number}`
      update.run(mergePolicy, targetID)
      insertWatch.run(
        "/project",
        targetID,
        JSON.stringify({
          state: "mergeReady",
          head,
          base,
          baseRevision: "a".repeat(40),
          observedAt: 1,
          openedAt: 1,
          brief: "ready",
          actionID,
          actionKey: `ready-${number}`,
          acknowledged: {},
          items: {},
          reviewers: [],
          approvals: [],
        }),
      )
      insertAction.run(
        actionID,
        "/project",
        targetID,
        JSON.stringify({
          id: actionID,
          projectDirectory: "/project",
          targetID,
          taskID,
          head,
          pullRequestNumber: number,
          pullRequestURL,
          kind: "mergeReady",
          brief: "ready",
        }),
        1,
      )
    }
  })
  return { actionID: `stack-action-${top[2]}`, targetID: top[1] }
}

test.each([true, false])(
  "an automatic stack completion requires acknowledged submission (%s) and contained delivery",
  async (acknowledged) => {
    const { repository, targets } = stackControlFixture()
    installPrDelivery(repository)
    const [taskID, , topNumber] = targets[1]!
    const owner = readyStackReviews(repository, targets, "auto")
    const command: StackHostCommand = async (_directory, executable, args) => {
      if (executable === "git")
        return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
      if (args.some((arg) => arg.includes("/stacks/102")))
        return { code: 1, stdout: "", stderr: "HTTP 404" }
      if (args.includes("stack") && args.includes("merge"))
        return { code: acknowledged ? 0 : 1, stdout: "", stderr: "GitHub rejected the request" }
      return {
        code: 0,
        stdout: args.some((arg) => arg.endsWith("/stacks"))
          ? remoteStackDiscovery(0, 105)
          : remoteStack(0, 105),
        stderr: "",
      }
    }
    const controls = new StackControls(
      repository,
      "project",
      "/project",
      command,
      undefined,
      undefined,
      undefined,
      createStackReviewGate(repository, "/project"),
    )
    const watches = new StackWatchStore(repository)
    expect(
      (
        await controls.call(
          { action: "select", taskID, selection: { kind: "prefix", through: topNumber } },
          { sessionID: "auto" },
        )
      ).status,
    ).toBe("selected")
    const lease = { signal: new AbortController().signal, assertCurrent() {} }
    const result = await controls.call(
      {
        action: "merge",
        taskID,
        mergeMethod: "merge",
        authorized: true,
        actionID: owner.actionID,
      },
      { sessionID: "runtime-review-watch", reviewActionLease: lease },
    )
    expect(result.status).toBe(acknowledged ? "merge-requested" : "unavailable")
    expect(watches.readMergeClaim("/project", owner.targetID)).toMatchObject({
      state: acknowledged ? "submitted" : "pending",
    })
    expect(
      repository.read((db) =>
        db
          .query<
            { pull_request_number: number; submission_state: string; operation_action_id: string },
            [string, string]
          >(
            `SELECT pull_request_number,submission_state,operation_action_id
           FROM runner_pr_auto_merge_submissions
           WHERE project_directory=? AND operation_action_id=? ORDER BY pull_request_number`,
          )
          .all("/project", owner.actionID),
      ),
    ).toEqual([
      {
        pull_request_number: 101,
        submission_state: acknowledged ? "submitted" : "attempted",
        operation_action_id: owner.actionID,
      },
      {
        pull_request_number: 102,
        submission_state: acknowledged ? "submitted" : "attempted",
        operation_action_id: owner.actionID,
      },
    ])
    const landedAt = "2026-12-08T15:00:00Z"
    const landed = [
      {
        repository: "github.com/acme/project",
        number: 101,
        url: "https://github.com/acme/project/pull/101",
        state: "MERGED",
        draft: false,
        branch: "feat/101",
        base: "main",
        head: "1".repeat(40),
        mergedAt: landedAt,
        mergeCommit: "a".repeat(40),
      },
      {
        repository: "github.com/acme/project",
        number: 102,
        url: "https://github.com/acme/project/pull/102",
        state: "MERGED",
        draft: false,
        branch: "feat/102",
        base: "feat/101",
        head: "2".repeat(40),
        mergedAt: landedAt,
        mergeCommit: "b".repeat(40),
      },
    ] as const
    expect(watches.resolveSubmittedMerge("/project", owner.targetID, landed)).toBe(true)
    const completions = () =>
      repository.read((db) =>
        db
          .query<{ action_json: string }, [string]>(
            `SELECT action_json FROM runner_pr_auto_merge_completions
         WHERE project_directory=? ORDER BY sequence`,
          )
          .all("/project")
          .map((row) => JSON.parse(row.action_json) as { pullRequestNumber: number }),
      )
    expect(completions()).toEqual([])
    const delivery = new PrDeliveryStore(repository)
    for (const [index, member] of landed.entries()) {
      const [, targetID] = targets[index]!
      const baseRevision = "a".repeat(40)
      repository.atomic((db) => {
        db.query("UPDATE code_review_integration_targets SET base_branch=? WHERE target_id=?").run(
          member.base,
          targetID,
        )
        delivery.replanIn(db, "/project", {
          targetID,
          expectedHead: member.head,
          baseBranch: member.base,
          baseRevision,
        })
      })
      const observation = {
        ...member,
        pullRequestNumber: member.number,
        pullRequestURL: member.url,
        authoritative: true,
        stackStatus: "gone" as const,
        defaultBranch: "main",
      }
      expect(delivery.observe("/project", targetID, observation).state).toBe("reconcile")
      expect(completions()).toHaveLength(acknowledged ? index : 0)
      if (acknowledged || index === 0)
        expect(
          delivery.observe("/project", targetID, {
            ...observation,
            containment: {
              status: "checked",
              contained: true,
              compareStatus: "ahead",
              aheadBy: 1,
              behindBy: 0,
              mergeCommit: member.mergeCommit,
              defaultBranch: "main",
              destinationBranch: "main",
            },
          }).state,
        ).toBe("merged")
    }
    expect(completions().map(({ pullRequestNumber }) => pullRequestNumber)).toEqual(
      acknowledged ? [101, 102] : [],
    )
  },
)

test("a successful manual stack route does not create automatic-merge attribution", async () => {
  const { repository, targets } = stackControlFixture()
  installPrDelivery(repository)
  const [taskID, , topNumber] = targets[1]!
  const owner = readyStackReviews(repository, targets, "manual")
  const command: StackHostCommand = async (_directory, executable, args) => {
    if (executable === "git")
      return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
    if (args.some((arg) => arg.includes("/stacks/102")))
      return { code: 1, stdout: "", stderr: "HTTP 404" }
    return {
      code: 0,
      stdout: args.some((arg) => arg.endsWith("/stacks"))
        ? remoteStackDiscovery(0, 105)
        : remoteStack(0, 105),
      stderr: "",
    }
  }
  const controls = new StackControls(
    repository,
    "project",
    "/project",
    command,
    undefined,
    undefined,
    undefined,
    createStackReviewGate(repository, "/project"),
  )
  expect(
    (
      await controls.call(
        { action: "select", taskID, selection: { kind: "prefix", through: topNumber } },
        { sessionID: "architect" },
      )
    ).status,
  ).toBe("selected")
  expect(
    (
      await controls.call(
        { action: "merge", taskID, mergeMethod: "merge", authorized: true },
        { sessionID: "architect" },
      )
    ).status,
  ).toBe("merge-requested")
  expect(new StackWatchStore(repository).readMergeClaim("/project", owner.targetID)).toMatchObject({
    state: "submitted",
  })
  expect(
    repository.read((db) =>
      db
        .query("SELECT 1 FROM runner_pr_auto_merge_submissions WHERE project_directory=?")
        .get("/project"),
    ),
  ).toBeFalsy()
})

afterEach(() => {
  for (const repository of integrationRepositories.splice(0)) repository.close()
  for (const path of integrationPaths.splice(0)) rmSync(path, { recursive: true, force: true })
})

test("stack controls select a prefix, hold it, and retain one canonical merge claim across tasks", async () => {
  const fixture = stackControlFixture()
  let mergedThrough = 0
  let mergeCalls = 0
  let top = 105
  const command = async (_directory: string, executable: "git" | "gh", args: string[]) => {
    if (executable === "git")
      return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
    if (args.includes("stack") && args.includes("merge")) {
      mergeCalls += 1
      expect(args).toContain("103")
      return { code: 1, stdout: "", stderr: "connection lost after GitHub accepted the request" }
    }
    if (args.some((arg) => arg.includes("/stacks/103")))
      return { code: 1, stdout: "", stderr: "HTTP 404" }
    if (args.some((arg) => arg.endsWith("/stacks")))
      return { code: 0, stdout: remoteStackDiscovery(mergedThrough, top), stderr: "" }
    return { code: 0, stdout: remoteStack(mergedThrough, top), stderr: "" }
  }
  const controls = new StackControls(fixture.repository, "project", "/project", command)
  const firstTask = fixture.targets[1]![0]
  const secondTask = fixture.targets[2]![0]
  const selected = await controls.call(
    { action: "select", taskID: firstTask, selection: { kind: "prefix", through: 103 } },
    { sessionID: "session-a" },
  )
  expect(selected.status).toBe("selected")
  if (selected.status !== "selected") throw new Error("selection failed")
  expect(selected.stack.selected).toEqual({ kind: "prefix", through: 103 })
  expect(selected.stack.stackPolicy).toBe("independent")
  const held = await controls.call(
    { action: "hold", taskID: firstTask, reason: "review later" },
    { sessionID: "session-a" },
  )
  expect(held.status).toBe("held")
  const reselected = await controls.call(
    { action: "select", taskID: firstTask, selection: { kind: "prefix", through: 103 } },
    { sessionID: "session-a" },
  )
  expect(reselected.status).toBe("selected")
  top = 106
  const merged = await controls.call(
    { action: "merge", taskID: firstTask, mergeMethod: "squash", authorized: true },
    { sessionID: "session-a" },
  )
  expect(merged).toMatchObject({
    status: "unavailable",
    reason: "connection lost after GitHub accepted the request",
  })
  expect(mergeCalls).toBe(1)
  fixture.repository.close()
  integrationRepositories.pop()
  const reopened = new TaskRepository(join(fixture.root, "tasks.sqlite"), "/project")
  integrationRepositories.push(reopened)
  const restarted = new StackControls(reopened, "project", "/project", command)
  const duplicate = await restarted.call(
    { action: "merge", taskID: secondTask, mergeMethod: "squash", authorized: true },
    { sessionID: "session-b" },
  )
  expect(duplicate.status).toBe("unavailable")
  expect(mergeCalls).toBe(1)
  const inspection = await restarted.call(
    { action: "inspect", taskID: firstTask },
    { sessionID: "session-a" },
  )
  expect(inspection.status).toBe("inspected")
  if (inspection.status !== "inspected") throw new Error("inspection failed")
  expect(inspection.stack.claim?.state).toBe("pending")
  expect(inspection.stack.claim?.members.map((member) => member.number)).toEqual([101, 102, 103])
  mergedThrough = 103
  const watcher = new StackWatchService({
    repository: reopened,
    directory: "/project",
    host: { observeStack: (input) => observeStack(input, command) },
  })
  await watcher.tick()
  const store = new StackWatchStore(reopened)
  expect(store.readMergeClaim("/project", fixture.targets[1]![1])).toBeUndefined()
  expect(store.readForTask("/project", fixture.targets[1]![1])).toMatchObject({
    memberState: "MERGED",
    selectedUpper: null,
  })
  expect(store.readForTask("/project", fixture.targets[2]![1])).toMatchObject({
    memberState: "OPEN",
    topPullRequest: 106,
  })
  expect(mergeCalls).toBe(1)
  await watcher.stop()
})

test("stack merge stops before GitHub when the current review gate is pending", async () => {
  const fixture = stackControlFixture()
  let mergeCalls = 0
  const command = async (_directory: string, executable: "git" | "gh", args: string[]) => {
    if (executable === "git")
      return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
    if (args.includes("stack") && args.includes("merge")) {
      mergeCalls += 1
      return { code: 0, stdout: "", stderr: "" }
    }
    if (args.some((arg) => arg.endsWith("/stacks")))
      return { code: 0, stdout: remoteStackDiscovery(0, 105), stderr: "" }
    return { code: 0, stdout: remoteStack(0, 105), stderr: "" }
  }
  const calls: number[][] = []
  const controls = new StackControls(
    fixture.repository,
    "project",
    "/project",
    command,
    undefined,
    undefined,
    undefined,
    async ({ members }) => {
      calls.push(members.map((member) => member.number))
      return { allowed: false, reason: "Pullfrog review is still pending" }
    },
  )
  const taskID = fixture.targets[1]![0]
  await controls.call(
    { action: "select", taskID, selection: { kind: "prefix", through: 103 } },
    { sessionID: "session" },
  )
  const result = await controls.call(
    { action: "merge", taskID, mergeMethod: "squash", authorized: true },
    { sessionID: "session" },
  )
  expect(result).toEqual({ status: "unavailable", reason: "Pullfrog review is still pending" })
  expect(calls).toEqual([[101, 102, 103]])
  expect(mergeCalls).toBe(0)
})

test("an expired review-action lease fences the stack merge after the final GitHub read", async () => {
  const fixture = stackControlFixture()
  const [taskID, targetID] = fixture.targets[1]!
  let armed = false
  let expired = false
  let commandsSubmitted = 0
  const command = async (
    _directory: string,
    executable: "git" | "gh",
    args: string[],
    signal?: AbortSignal,
  ) => {
    if (executable === "git")
      return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
    if (args.includes("merge")) commandsSubmitted++
    signal?.throwIfAborted()
    if (args.some((arg) => arg.endsWith("/stacks")))
      return { code: 0, stdout: remoteStackDiscovery(0, 105), stderr: "" }
    if (args.some((arg) => arg.endsWith("/stacks/102"))) {
      if (armed) expired = true
      return { code: 1, stdout: "", stderr: "HTTP 404" }
    }
    return { code: 0, stdout: remoteStack(0, 105), stderr: "" }
  }
  const controls = new StackControls(fixture.repository, "project", "/project", command)
  await controls.call(
    { action: "select", taskID, selection: { kind: "prefix", through: 102 } },
    { sessionID: "session" },
  )
  const mergeWithLease = (isExpired: () => boolean) => {
    const controller = new AbortController()
    return controls.call(
      { action: "merge", taskID, mergeMethod: "squash", authorized: true },
      {
        sessionID: "runtime-review-watch",
        reviewActionLease: {
          signal: controller.signal,
          assertCurrent() {
            if (isExpired()) {
              controller.abort(new DOMException("The review action lease expired.", "AbortError"))
              controller.signal.throwIfAborted()
            }
          },
        },
      },
    )
  }
  armed = true
  expect(await mergeWithLease(() => expired)).toMatchObject({
    status: "unavailable",
    reason: expect.stringContaining("expired"),
  })
  expect(expired).toBe(true)
  expect(commandsSubmitted).toBe(0)

  armed = false
  const watches = new StackWatchStore(fixture.repository)
  const readClaim = () => watches.readMergeClaim("/project", targetID)
  expect(await mergeWithLease(() => Boolean(readClaim()))).toMatchObject({
    status: "unavailable",
    reason: expect.stringContaining("expired"),
  })
  expect(commandsSubmitted).toBe(0)
  expect(readClaim()).toBeUndefined()
})

test("stack controls reconcile the bound task before controls and after delivery changes", async () => {
  const fixture = stackControlFixture()
  const taskID = fixture.targets[1]![0]
  const reconciled: string[] = []
  const command = async (_directory: string, executable: "git" | "gh", args: string[]) => {
    if (executable === "git")
      return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
    if (args.some((arg) => arg.endsWith("/stacks")))
      return { code: 0, stdout: remoteStackDiscovery(0, 105), stderr: "" }
    return { code: 0, stdout: remoteStack(0, 105), stderr: "" }
  }
  const controls = new StackControls(
    fixture.repository,
    "project",
    "/project",
    command,
    undefined,
    async (targetID) => {
      reconciled.push(targetID)
      return {
        state: "stacked",
        currentHead: null,
        currentBaseBranch: null,
        currentBaseRevision: null,
      }
    },
  )
  await controls.call({ action: "inspect", taskID }, { sessionID: "session" })
  await controls.call(
    { action: "select", taskID, selection: { kind: "prefix", through: 103 } },
    { sessionID: "session" },
  )
  await controls.call({ action: "hold", taskID, reason: "pause" }, { sessionID: "session" })
  expect(reconciled).toEqual([fixture.targets[1]![1], fixture.targets[1]![1]])
})

test("replan requires the reviewed head and delegates the new base to the task store", async () => {
  const fixture = stackControlFixture()
  const taskID = fixture.targets[1]![0]
  const replans: Array<{
    targetID: string
    expectedHead: string
    baseBranch: string
    baseRevision: string
  }> = []
  const command = async (_directory: string, executable: "git" | "gh", args: string[]) => {
    if (executable === "git")
      return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
    if (args.some((arg) => arg.endsWith("/stacks")))
      return { code: 0, stdout: remoteStackDiscovery(0, 105), stderr: "" }
    const value = JSON.parse(remoteStack(0, 105)) as {
      pull_requests: Array<{ number: number; base: { ref: string; repo: { url: string } } }>
    }
    for (const member of value.pull_requests)
      member.base = {
        ...member.base,
        ...(member.number === 102 ? { sha: "1".repeat(40) } : {}),
      } as typeof member.base
    return { code: 0, stdout: JSON.stringify(value), stderr: "" }
  }
  const controls = new StackControls(
    fixture.repository,
    "project",
    "/project",
    command,
    undefined,
    undefined,
    async (input) => replans.push(input),
  )
  const result = await controls.call(
    {
      action: "replan",
      taskID,
      authorized: true,
      reviewedHead: "2".repeat(40),
      baseBranch: "feat/101",
      baseRevision: "1".repeat(40),
    },
    { sessionID: "session" },
  )
  expect(result.status).toBe("replanned")
  expect(replans).toEqual([
    {
      targetID: fixture.targets[1]![1],
      expectedHead: "2".repeat(40),
      baseBranch: "feat/101",
      baseRevision: "1".repeat(40),
    },
  ])
  const stale = await controls.call(
    {
      action: "replan",
      taskID,
      authorized: true,
      reviewedHead: "2".repeat(40),
      baseBranch: "feat/101",
      baseRevision: "f".repeat(40),
    },
    { sessionID: "session" },
  )
  expect(stale.status).toBe("unavailable")
  expect(replans).toHaveLength(1)
})

test("replan can adopt the exact base of a PR that split out of a deleted stack", async () => {
  const fixture = stackControlFixture()
  const taskID = fixture.targets[1]![0]
  const replans: string[] = []
  const command = async (_directory: string, executable: "git" | "gh", args: string[]) => {
    if (executable === "git")
      return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
    if (args.some((arg) => arg.endsWith("/stacks"))) return { code: 0, stdout: "[]", stderr: "" }
    if (args.some((arg) => arg.endsWith("/stacks/7")))
      return { code: 1, stdout: "", stderr: "GitHub stack was not found (404)" }
    return {
      code: 0,
      stdout: JSON.stringify({
        number: 102,
        html_url: "https://github.com/acme/project/pull/102",
        state: "open",
        draft: false,
        merged_at: null,
        merge_commit_sha: null,
        base: {
          ref: "feat/101",
          sha: "1".repeat(40),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
        head: {
          ref: "feat/102",
          sha: "2".repeat(40),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
      }),
      stderr: "",
    }
  }
  const controls = new StackControls(
    fixture.repository,
    "project",
    "/project",
    command,
    undefined,
    undefined,
    async (input) => replans.push(`${input.baseBranch}:${input.baseRevision}`),
  )
  const result = await controls.call(
    {
      action: "replan",
      taskID,
      authorized: true,
      reviewedHead: "2".repeat(40),
      baseBranch: "feat/101",
      baseRevision: "1".repeat(40),
    },
    { sessionID: "session" },
  )
  expect(result.status).toBe("replanned")
  expect(replans).toEqual([`feat/101:${"1".repeat(40)}`])
})

test("inspection reaches a standalone PR even when its old watch binding is gone", async () => {
  const fixture = stackControlFixture()
  const taskID = fixture.targets[1]![0]
  const targetID = fixture.targets[1]![1]
  fixture.repository.atomic((db) => {
    db.query("DELETE FROM runner_stack_watch_targets WHERE target_id=?").run(targetID)
    db.query("UPDATE runner_stack_watches SET target_id=NULL,task_id=NULL WHERE target_id=?").run(
      targetID,
    )
  })
  const command = async (_directory: string, executable: "git" | "gh", args: string[]) => {
    if (executable === "git")
      return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
    if (args.some((arg) => arg.endsWith("/stacks"))) return { code: 0, stdout: "[]", stderr: "" }
    if (args.some((arg) => arg.endsWith("/stacks/7")))
      return { code: 1, stdout: "", stderr: "GitHub stack was not found (404)" }
    return {
      code: 0,
      stdout: JSON.stringify({
        number: 102,
        html_url: "https://github.com/acme/project/pull/102",
        state: "open",
        draft: false,
        merged_at: null,
        merge_commit_sha: null,
        base: {
          ref: "feat/101",
          sha: "1".repeat(40),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
        head: {
          ref: "feat/102",
          sha: "2".repeat(40),
          repo: { url: "https://api.github.com/repos/acme/project" },
        },
      }),
      stderr: "",
    }
  }
  const controls = new StackControls(fixture.repository, "project", "/project", command)
  const result = await controls.call({ action: "inspect", taskID }, { sessionID: "session" })
  if (result.status === "unavailable") throw new Error(result.reason)
  expect(result.status).toBe("inspected")
  if (result.status !== "inspected") throw new Error("inspection failed")
  expect(result.stack.kind).toBe("standalone")
  if (result.stack.kind !== "standalone") throw new Error("standalone observation failed")
  expect(result.stack.pullRequest).toMatchObject({
    number: 102,
    base: "feat/101",
    head: "2".repeat(40),
  })
  const replans: string[] = []
  const replanControls = new StackControls(
    fixture.repository,
    "project",
    "/project",
    command,
    undefined,
    undefined,
    async (input) => replans.push(`${input.baseBranch}:${input.baseRevision}`),
  )
  const replanned = await replanControls.call(
    {
      action: "replan",
      taskID,
      authorized: true,
      reviewedHead: "2".repeat(40),
      baseBranch: "feat/101",
      baseRevision: "1".repeat(40),
    },
    { sessionID: "session" },
  )
  expect(replanned.status).toBe("replanned")
  expect(replans).toEqual([`feat/101:${"1".repeat(40)}`])
})

test("production reconciliation and review gate submit only the ready bottom prefix", async () => {
  const { repository, targets } = stackControlFixture()
  installPrDelivery(repository)
  const [taskID, , number, branch, tip] = targets[0]!
  const head = tip.repeat(40),
    base = "a".repeat(40)
  let now = 1,
    merges = 0
  const directory = repository.projectDirectory
  const repo = "github.com/acme/project"
  const service = new PrDeliveryService({
    directory,
    repository,
    now: () => now,
    host: {
      observePullRequest: async () => ({
        authoritative: true,
        repository: repo,
        pullRequestNumber: number,
        pullRequestURL: "https://github.com/acme/project/pull/101",
        branch,
        head,
        base: "main",
        baseRevision: base,
        state: "OPEN",
        draft: false,
        mergedAt: null,
        stackStatus: "stacked",
        stack: {
          number: 7,
          trunk: "main",
          repository: repo,
          members: [{ number, head, branch, base: "main", state: "OPEN", mergedAt: null }],
        },
        review: {
          head,
          authorLogin: "owner",
          decision: "APPROVED",
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          autoMergeAllowed: true,
          autoMergeEnabled: false,
          requestedUsers: [],
          requestedTeams: [],
          requestedBots: [],
          reviews: [],
          threads: [],
          comments: [],
          checks: [],
          complete: true,
        },
      }),
    },
  })
  const command: StackHostCommand = async (_dir, executable, args) => {
    if (executable === "git")
      return { code: 0, stdout: "https://github.com/acme/project.git", stderr: "" }
    if (args.some((a) => a.endsWith("/stacks/101")))
      return { code: 1, stdout: "", stderr: "HTTP 404" }
    if (args.includes("merge")) {
      expect(args).toContain("101")
      merges++
      return { code: 1, stdout: "", stderr: "mock remote accepted the prefix" }
    }
    return {
      code: 0,
      stdout: args.some((a) => a.endsWith("/stacks"))
        ? remoteStackDiscovery(0, 105)
        : remoteStack(0, 105),
      stderr: "",
    }
  }
  try {
    const controls = new StackControls(
      repository,
      "project",
      directory,
      command,
      undefined,
      (id) => service.reconcileTaskPR(id),
      undefined,
      createStackReviewGate(repository, directory),
    )
    expect(
      (
        await controls.call(
          { action: "select", taskID, selection: { kind: "prefix", through: number } },
          { sessionID: "owner" },
        )
      ).status,
    ).toBe("selected")
    now += 300000
    const result = await controls.call(
      { action: "merge", taskID, mergeMethod: "merge", authorized: true },
      { sessionID: "owner" },
    )
    expect(result).toMatchObject({ reason: "mock remote accepted the prefix" })
    expect(merges).toBe(1)
  } finally {
    await service.stop()
  }
})
