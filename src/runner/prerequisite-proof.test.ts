import { expect, test } from "bun:test"
import {
  evaluateTaskPrerequisiteIntegration,
  evaluatePrerequisiteIntegration,
  type PrerequisiteIntegrationRow,
  type TaskPrerequisiteIntegrationRow,
} from "./prerequisite-proof.ts"

const directory = "/project"
const artifact = "a".repeat(40)
const head = "b".repeat(40)
const baseline = "c".repeat(40)
const row = (): PrerequisiteIntegrationRow => ({
  plan_id: "parent",
  project_directory: directory,
  state: "integrated",
  artifact,
  accepted_id: 2,
  accepted_version: 3,
  accepted_payload: JSON.stringify({ artifact }),
  integration_id: 4,
  integration_version: 3,
  integration_payload: JSON.stringify({ artifact, head, branch: "main", reason: "reviewed" }),
  invalidation_id: 1,
})
const recorder = () => {
  const calls: string[][] = []
  return {
    calls,
    git: async (_directory: string, args: string[]) => {
      calls.push(args)
      return args[0] === "rev-parse" ? baseline : ""
    },
  }
}

test("valid integration proves the artifact in the baseline for dispatch and selected-baseline proof", async () => {
  for (const state of ["cleaning", "cleanup-blocked", "integrated"]) {
    for (const selected of [undefined, baseline]) {
      const probe = recorder()
      expect(
        await evaluatePrerequisiteIntegration(
          directory,
          ["parent"],
          [{ ...row(), state }],
          probe.git,
          selected,
        ),
      ).toBe(baseline)
      expect(probe.calls).toEqual([
        ...(selected === undefined ? [["rev-parse", "HEAD"]] : []),
        ["rev-parse", `${baseline}^{commit}`],
        ["merge-base", "--is-ancestor", artifact, baseline],
      ])
    }
  }

  const firstMerge = "d".repeat(40)
  const secondMerge = "e".repeat(40)
  const first = { reviewedCommit: head, mergeCommit: firstMerge }
  const second = { reviewedCommit: artifact, mergeCommit: secondMerge }
  const delivered = (taskDeliveries: unknown) => ({
    ...row(),
    integration_payload: JSON.stringify({ artifact, reason: "Both PRs landed", taskDeliveries }),
  })
  const cases = [
    { landings: [first, second], ancestors: [firstMerge, secondMerge], expected: baseline },
    { landings: [first, second], ancestors: [head, secondMerge], expected: baseline },
    { landings: [first, second], ancestors: [head, artifact], expected: baseline },
    {
      landings: [{ reviewedCommit: head }, { reviewedCommit: artifact }],
      ancestors: [head, artifact],
      expected: baseline,
    },
    { landings: [first, second], ancestors: [firstMerge], expected: undefined },
    { landings: [first, second], ancestors: [secondMerge], expected: undefined },
  ]
  for (const { landings, ancestors, expected } of cases) {
    expect(
      await evaluatePrerequisiteIntegration(
        directory,
        ["parent"],
        [delivered(landings)],
        async (_directory, args) => {
          if (args[0] === "rev-parse") return baseline
          if (!ancestors.includes(args[2]!)) throw new Error("Commit is not an ancestor")
          return ""
        },
        baseline,
        (commit) => {
          expect([head, artifact]).toContain(commit)
          return undefined
        },
      ),
    ).toBe(expected)
  }
  for (const partial of [[], [first, { ...second, reviewedCommit: "main" }]]) {
    const probe = recorder()
    expect(
      await evaluatePrerequisiteIntegration(
        directory,
        ["parent"],
        [delivered(partial)],
        probe.git,
        baseline,
      ),
    ).toBeUndefined()
    expect(probe.calls).toEqual([])
  }
})

test("all durable evidence is validated before starting any Git process", async () => {
  const invalid: Partial<PrerequisiteIntegrationRow>[] = [
    { project_directory: "/foreign" },
    { plan_id: "foreign" },
    { state: "cancelled" },
    { artifact: null },
    { accepted_id: null },
    { accepted_version: null },
    { integration_id: null },
    { integration_version: null },
    { accepted_id: 4 },
    { integration_version: 2 },
    { invalidation_id: 2 },
    { invalidation_id: NaN },
    { accepted_payload: "{broken" },
    { accepted_payload: "null" },
    { accepted_payload: JSON.stringify({ artifact: head }) },
    { integration_payload: "[]" },
    { integration_payload: "{broken" },
    {
      integration_payload: JSON.stringify({
        artifact: head,
        head,
        branch: "main",
        reason: "reviewed",
      }),
    },
    { integration_payload: JSON.stringify({ artifact, head, branch: " ", reason: "reviewed" }) },
    { integration_payload: JSON.stringify({ artifact, head, branch: "main", reason: " " }) },
    {
      integration_payload: JSON.stringify({
        artifact,
        head: "bad",
        branch: "main",
        reason: "reviewed",
      }),
    },
  ]
  for (const change of invalid) {
    const probe = recorder()
    expect(
      await evaluatePrerequisiteIntegration(
        directory,
        ["parent"],
        [{ ...row(), ...change }],
        probe.git,
      ),
    ).toBeUndefined()
    expect(probe.calls).toEqual([])
  }
  const probe = recorder()
  expect(
    await evaluatePrerequisiteIntegration(
      directory,
      ["parent", "second"],
      [row(), { ...row(), plan_id: "second", accepted_id: null }],
      probe.git,
    ),
  ).toBeUndefined()
  expect(
    await evaluatePrerequisiteIntegration(directory, ["parent"], [], probe.git),
  ).toBeUndefined()
  expect(
    await evaluatePrerequisiteIntegration(
      directory,
      ["parent", "parent"],
      [row(), row()],
      probe.git,
    ),
  ).toBeUndefined()
  expect(probe.calls).toEqual([])
})

test("changed evidence and ancestry are rechecked on every decision without a cached pass", async () => {
  const current = row()
  const probe = recorder()
  expect(await evaluatePrerequisiteIntegration(directory, ["parent"], [current], probe.git)).toBe(
    baseline,
  )
  current.invalidation_id = current.accepted_id
  probe.calls.length = 0
  expect(
    await evaluatePrerequisiteIntegration(directory, ["parent"], [current], probe.git),
  ).toBeUndefined()
  expect(probe.calls).toEqual([])
  current.accepted_id = 5
  current.integration_id = 6
  current.artifact = "d".repeat(40)
  current.accepted_payload = JSON.stringify({ artifact: current.artifact })
  current.integration_payload = JSON.stringify({
    artifact: current.artifact,
    head,
    branch: "changed",
    reason: "fresh integration",
  })
  expect(await evaluatePrerequisiteIntegration(directory, ["parent"], [current], probe.git)).toBe(
    baseline,
  )
  expect(probe.calls[2]).toEqual(["merge-base", "--is-ancestor", current.artifact, baseline])
  for (let failAt = 0; failAt < 3; failAt++) {
    let calls = 0
    expect(
      await evaluatePrerequisiteIntegration(
        directory,
        ["parent"],
        [current],
        async (_directory, args) => {
          if (calls++ === failAt) throw new Error("Git evidence unavailable")
          return args[0] === "rev-parse" ? baseline : ""
        },
      ),
    ).toBeUndefined()
    expect(calls).toBe(failAt + 1)
  }
})

test("task prerequisites require a current recorded landing and fresh artifact containment", async () => {
  const taskID = "task-a"
  const currentBranch = "main"
  const integratedHead = "d".repeat(40)
  const taskRow = (): TaskPrerequisiteIntegrationRow => ({
    plan_id: "plan",
    task_id: taskID,
    project_directory: directory,
    node_state: "accepted",
    artifact,
    integration_id: 12,
    // Legacy task integration records predate `reason`; branch, artifact and head remain readable.
    integration_payload: JSON.stringify({ artifact, branch: currentBranch, head: integratedHead }),
  })
  const gitCalls: string[][] = []
  const successfulGit = async (_directory: string, args: string[]) => {
    gitCalls.push(args)
    if (args[0] === "rev-parse") return baseline
    return ""
  }
  expect(
    await evaluateTaskPrerequisiteIntegration(
      directory,
      currentBranch,
      [taskID],
      [],
      successfulGit,
    ),
  ).toMatchObject({ status: "waiting" })
  expect(
    await evaluateTaskPrerequisiteIntegration(
      directory,
      currentBranch,
      [taskID],
      [taskRow()],
      successfulGit,
      baseline,
    ),
  ).toEqual({ status: "ready", baseline })
  expect(gitCalls).toEqual([
    ["rev-parse", `${baseline}^{commit}`],
    ["merge-base", "--is-ancestor", artifact, baseline],
  ])
  gitCalls.length = 0
  expect(
    await evaluateTaskPrerequisiteIntegration(
      directory,
      currentBranch,
      [taskID, "task-b"],
      [taskRow(), { ...taskRow(), plan_id: "second-plan" }],
      successfulGit,
      baseline,
    ),
  ).toMatchObject({ status: "waiting" })
  expect(gitCalls).toEqual([])
  const managedRow = {
    ...taskRow(),
    integration_payload: JSON.stringify({
      artifact,
      branch: currentBranch,
      head: integratedHead,
      targetID: "target-a",
    }),
  }
  expect(
    await evaluateTaskPrerequisiteIntegration(
      directory,
      currentBranch,
      [taskID],
      [managedRow],
      successfulGit,
      baseline,
      undefined,
      "target-a",
    ),
  ).toMatchObject({ status: "ready", baseline })
  expect(
    await evaluateTaskPrerequisiteIntegration(
      directory,
      currentBranch,
      [taskID],
      [managedRow],
      successfulGit,
      baseline,
      undefined,
      "target-b",
    ),
  ).toMatchObject({ status: "waiting" })
  for (const modified of [
    { ...taskRow(), node_state: "queued" },
    { ...taskRow(), project_directory: "/foreign" },
    { ...taskRow(), artifact: null },
    { ...taskRow(), integration_payload: "{broken" },
    {
      ...taskRow(),
      integration_payload: JSON.stringify({ artifact, branch: "other", head: integratedHead }),
    },
  ]) {
    gitCalls.length = 0
    expect(
      (
        await evaluateTaskPrerequisiteIntegration(
          directory,
          currentBranch,
          [taskID],
          [modified as TaskPrerequisiteIntegrationRow],
          successfulGit,
          baseline,
        )
      ).status,
    ).toBe("waiting")
    expect(gitCalls).toEqual([])
  }
  expect(
    await evaluateTaskPrerequisiteIntegration(
      directory,
      currentBranch,
      [taskID, taskID],
      [taskRow()],
      successfulGit,
    ),
  ).toMatchObject({ status: "waiting" })
})
