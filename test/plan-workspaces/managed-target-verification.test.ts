import { expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { git } from "../../src/runner/artifacts.ts"
import {
  acceptedScope,
  attemptCheck,
  drive,
  fixture,
  runPlan,
  taskEvents,
  useRuntimeFixtureCleanup,
} from "../../src/runner/runtime.fixture.ts"

useRuntimeFixtureCleanup()

function commitTreeWithFile(
  directory: string,
  parent: string,
  path: string,
  content: string,
  message: string,
): string {
  const blob = git(directory, ["hash-object", "-w", "--stdin"], content)
  const entries = git(directory, ["ls-tree", parent])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [mode, type, objectID, entryPath] = line.split(/[\t ]/, 4)
      return {
        mode: mode!,
        type: type!,
        objectID: entryPath === path ? blob : objectID!,
        path: entryPath!,
      }
    })
  if (!entries.some((entry) => entry.path === path))
    entries.push({ mode: "100644", type: "blob", objectID: blob, path })
  const tree = git(
    directory,
    ["mktree"],
    entries
      .map((entry) => `${entry.mode} ${entry.type} ${entry.objectID}\t${entry.path}`)
      .join("\n"),
  )
  return git(directory, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    "-p",
    parent,
    "-m",
    message,
  ])
}

function commitTreeWithParents(
  directory: string,
  tree: string,
  parents: string[],
  message: string,
) {
  return git(directory, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit-tree",
    tree,
    ...parents.flatMap((parent) => ["-p", parent]),
    "-m",
    message,
  ])
}

function crissCrossCandidate(f: ReturnType<typeof fixture>, includeEscape = false) {
  const target = commitTreeWithFile(f.root, f.base, "target-only.txt", "target\n", "target")
  const side = commitTreeWithParents(
    f.root,
    git(f.root, ["rev-parse", `${f.base}^{tree}`]),
    [f.base],
    "independent side",
  )
  let candidateTreeCommit = commitTreeWithFile(f.root, target, "a.txt", "a", "task tree")
  if (includeEscape)
    candidateTreeCommit = commitTreeWithFile(
      f.root,
      candidateTreeCommit,
      "escape.txt",
      "escape",
      "escape tree",
    )
  const candidate = commitTreeWithParents(
    f.root,
    git(f.root, ["rev-parse", `${candidateTreeCommit}^{tree}`]),
    [target, side],
    "candidate merge",
  )
  const unrelatedHome = commitTreeWithParents(
    f.root,
    git(f.root, ["rev-parse", `${target}^{tree}`]),
    [side, target],
    "unrelated home merge",
  )
  git(f.root, ["branch", "feature/managed", target])
  return { target, side, candidate, unrelatedHome }
}

const branch = "feature/managed"
const ref = `refs/heads/${branch}`

async function selectManagedTarget(f: ReturnType<typeof fixture>, head: string) {
  await f.runtime.command(
    {
      requestID: "select-managed-verification-target",
      planID: f.receipt.planID,
      action: "integration-target",
      targetBranch: branch,
      expectedTargetHead: head,
      targetBaseBranch: "main",
      targetBaseRevision: f.base,
      targetTaskIDs: [f.tasks[0]!.id],
      reason: "Verify this isolated task against its selected feature target.",
    },
    "owner",
  )
}

test.each([
  "managed-target",
  "ambiguous-target",
  "foreign-target",
  "uncontained-target",
  "unreviewed-change",
  "protected-change",
] as const)(
  "isolated verification reviews the managed target without exempting unsafe ancestry or scope (%s)",
  async (scenario) => {
    const f = fixture({
      delayed: true,
      repair: true,
      ...(scenario === "protected-change" ? { protectedScope: ["escape.txt"] } : {}),
    })
    const planID = f.receipt.planID
    const taskID = f.tasks[0]!.id
    const graph = crissCrossCandidate(
      f,
      scenario === "protected-change" || scenario === "unreviewed-change",
    )
    await selectManagedTarget(f, graph.target)
    git(f.root, ["reset", "--hard", graph.unrelatedHome])

    await runPlan(f)
    await drive(f.runtime, 3)
    const attempt = f.store.attempts(planID)[0]!
    expect(attempt.base_commit).toBe(graph.target)
    expect(
      git(f.root, ["merge-base", "--all", graph.candidate, graph.unrelatedHome]).split("\n"),
    ).toHaveLength(2)
    expect(git(f.root, ["merge-base", "--all", graph.candidate, graph.target])).toBe(graph.target)

    rmSync(join(attempt.workspace, "a.txt"), { force: true })
    if (scenario === "unreviewed-change" || scenario === "protected-change")
      rmSync(join(attempt.workspace, "escape.txt"), { force: true })
    git(attempt.workspace, ["reset", "--hard", graph.candidate])

    if (scenario === "ambiguous-target")
      git(f.root, ["update-ref", `refs/heads/${branch}`, graph.unrelatedHome])
    if (scenario === "foreign-target")
      f.repository.atomic((db) =>
        db
          .query(
            "UPDATE code_review_integration_targets SET project_id='foreign-project' WHERE project_directory=? AND branch=?",
          )
          .run(f.root, branch),
      )
    if (scenario === "uncontained-target") {
      const orphan = commitTreeWithParents(
        f.root,
        git(f.root, ["rev-parse", `${f.base}^{tree}`]),
        [],
        "uncontained target",
      )
      git(f.root, ["update-ref", `refs/heads/${branch}`, orphan])
    }

    f.completeWorker(attempt.session_id)
    await drive(f.runtime, 8)

    if (scenario === "protected-change") {
      const plan = f.store.plan(planID)!
      expect(plan.state).toBe("blocked")
      expect(taskEvents(f, planID, taskID, "REPAIR")).toEqual([])
      const decision = f.store.latestTransition<{ kind: string; paths: string[] }>(
        planID,
        taskID,
        "SCOPE_DECISION_REQUIRED",
      )
      expect(decision?.kind).toBe("protected")
      expect(decision?.paths).toContain("escape.txt")
      expect(plan.reason).toContain("escape.txt")
    } else if (
      scenario === "ambiguous-target" ||
      scenario === "foreign-target" ||
      scenario === "uncontained-target"
    ) {
      const plan = f.store.plan(planID)!
      expect(plan.state).toBe("blocked")
      expect(plan.reason).toContain(
        scenario === "ambiguous-target"
          ? "unique merge base"
          : scenario === "foreign-target"
            ? "another OpenCode project"
            : "no longer contains its selected base",
      )
      expect(f.store.attempts(planID)).toHaveLength(1)
      expect(f.store.attempts(planID)[0]).toMatchObject({ id: attempt.id, state: "verifying" })
      expect(f.store.effects(planID).some((effect) => effect.kind.startsWith("verify:"))).toBe(
        false,
      )
      expect(taskEvents(f, planID, taskID, "REPAIR")).toEqual([])
      expect(git(attempt.workspace, ["rev-parse", "HEAD"])).toBe(graph.candidate)

      if (scenario === "foreign-target")
        f.repository.atomic((db) =>
          db
            .query(
              "UPDATE code_review_integration_targets SET project_id='project' WHERE project_directory=? AND branch=?",
            )
            .run(f.root, branch),
        )
      else git(f.root, ["update-ref", `refs/heads/${branch}`, graph.target])
      await f.runtime.command(
        { requestID: "reconcile-managed-verification-target", planID, action: "reconcile" },
        "owner",
      )
      await drive(f.runtime, 10)
    }

    const finalPlan = f.store.plan(planID)!
    const finalAttempt = f.store.attempts(planID)[0]!
    const finalNode = f.store.nodes(planID)[0]!
    if (scenario === "protected-change") expect(finalPlan.state).toBe("blocked")
    expect(finalNode.state).toBe(scenario === "protected-change" ? "verifying" : "accepted")
    expect(f.store.attempts(planID).map((item) => item.id)).toEqual([attempt.id])
    expect(taskEvents(f, planID, taskID, "REPAIR")).toEqual([])
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(graph.unrelatedHome)
    expect(git(attempt.workspace, ["rev-parse", "HEAD"])).toBe(graph.candidate)
    expect(git(f.root, ["rev-parse", `refs/heads/${branch}`])).toBe(graph.target)
    if (finalNode.state === "accepted") {
      expect(attemptCheck(f, taskID, finalAttempt.id)).toMatchObject({
        artifact: graph.candidate,
        exitCode: 0,
      })
      const reportedPaths = acceptedScope(f, planID)?.created.map(({ path }) => path) ?? []
      if (scenario === "unreviewed-change") expect(reportedPaths).toContain("escape.txt")
      else expect(reportedPaths).not.toContain("target-only.txt")
    }
  },
)

test.each(["protected", "divergence"] as const)(
  "a recorded candidate loses its %s exemption when the managed target no longer contains the change",
  async (kind) => {
    const path = "seed.txt"
    const f = fixture({
      delayed: true,
      repair: true,
      taskFiles: [{ name: "a", path: "a.txt" }],
      ...(kind === "protected" ? { protectedScope: [path] } : {}),
    })
    const planID = f.receipt.planID
    const taskID = f.tasks[0]!.id
    git(f.root, ["branch", branch, f.base])
    await selectManagedTarget(f, f.base)
    await runPlan(f)
    await drive(f.runtime, 3)
    const attempt = f.store.attempts(planID)[0]!
    expect(attempt.base_commit).toBe(f.base)
    const advance = commitTreeWithFile(f.root, f.base, path, "reviewed\n", "advance target")
    const candidate = commitTreeWithFile(f.root, advance, "a.txt", "a", "task change")
    git(f.root, ["update-ref", ref, advance])
    git(attempt.workspace, ["reset", "--hard", candidate])

    f.completeWorker(attempt.session_id)
    await f.runtime.tick()
    expect(f.store.effects(planID).find((effect) => effect.kind === "verify:content")).toBeDefined()
    expect(f.store.attempts(planID)[0]).toMatchObject({ artifact: candidate, state: "verifying" })

    git(f.root, ["update-ref", ref, f.base, advance])
    await drive(f.runtime, 5)
    if (kind === "protected") {
      expect(f.store.nodes(planID)[0]?.state).toBe("verifying")
      expect(f.store.plan(planID)).toMatchObject({ state: "blocked" })
      expect(f.store.latestTransition(planID, taskID, "SCOPE_DECISION_REQUIRED")).toMatchObject({
        kind,
        paths: [path],
      })
    } else {
      // A scope divergence no longer gates completion: it rides acceptance with its report.
      expect(f.store.nodes(planID)[0]?.state).toBe("accepted")
      expect(f.store.plan(planID)).toMatchObject({ state: "accepted" })
      expect(taskEvents(f, planID, taskID, "SCOPE_DECISION_REQUIRED")).toHaveLength(0)
      const reported = JSON.parse(taskEvents(f, planID, taskID, "SCOPE_REPORTED").at(-1)!.payload)
      expect(reported.divergences.map((item: { path: string }) => item.path)).toContain(path)
    }
    expect(taskEvents(f, planID, taskID, "REPAIR")).toEqual([])

    git(f.root, ["update-ref", ref, advance, f.base])
    await f.runtime.command({ requestID: "reconcile-target", planID, action: "reconcile" }, "owner")
    await drive(f.runtime, 8)
    expect(f.store.attempts(planID)).toHaveLength(1)
    expect(f.store.attempts(planID)[0]).toMatchObject({
      id: attempt.id,
      artifact: candidate,
      state: "accepted",
    })
    expect(attemptCheck(f, taskID, attempt.id)).toMatchObject({ artifact: candidate, exitCode: 0 })
  },
)

test("a retained worker rechecks protected changes after its target moves", async () => {
  const path = "seed.txt"
  const f = fixture({
    delayed: true,
    repair: true,
    protectedScope: [path],
    taskFiles: [{ name: "a", path: "a.txt" }],
  })
  const planID = f.receipt.planID
  const taskID = f.tasks[0]!.id
  git(f.root, ["branch", branch, f.base])
  await selectManagedTarget(f, f.base)
  await runPlan(f)
  await drive(f.runtime, 3)

  const first = f.store.attempts(planID)[0]!
  const advance = commitTreeWithFile(f.root, f.base, path, "reviewed\n", "advance target")
  const candidate = commitTreeWithFile(f.root, advance, "a.txt", "wrong", "failing task change")
  git(f.root, ["update-ref", ref, advance])
  git(first.workspace, ["reset", "--hard", candidate])
  f.completeWorker(first.session_id)
  await drive(f.runtime, 8)

  const repair = f.store.attempt(first.id)!
  expect(repair).toMatchObject({
    artifact: candidate,
    state: "running",
    session_id: first.session_id,
  })
  expect(repair.message_id).not.toBe(first.message_id)
  const contentChecks = () =>
    f.store
      .effects(planID)
      .filter((effect) => effect.kind === "verify:content" && effect.attempt_id === repair.id)
  const checkedBeforeTargetMoved = contentChecks().map((effect) => effect.id)
  git(f.root, ["update-ref", ref, f.base, advance])
  f.completeWorker(repair.session_id)
  await drive(f.runtime, 5)

  expect(f.store.plan(planID)).toMatchObject({ state: "blocked" })
  expect(f.store.attempt(first.id)).toMatchObject({ id: repair.id, state: "verifying" })
  expect(f.store.latestTransition(planID, taskID, "SCOPE_DECISION_REQUIRED")).toMatchObject({
    kind: "protected",
    paths: [path],
  })
  expect(contentChecks().map((effect) => effect.id)).toEqual(checkedBeforeTargetMoved)
})
