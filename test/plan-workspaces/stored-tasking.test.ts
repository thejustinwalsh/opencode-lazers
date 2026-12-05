import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PlanningBody, fieldHashes, validateBody } from "../../src/planning/draft.ts"
import { PlanningStore } from "../../src/planning/store.ts"
import { PlanTaskInput, PlanTasker } from "../../src/planning/tasking.ts"
import { submitPlanReceipt } from "../../src/runner/tools.ts"
import { fixture, useRuntimeFixtureCleanup } from "../../src/runner/runtime.fixture.ts"
import { git } from "../../src/runner/artifacts.ts"
import { taskSubmitter } from "../../src/tools.ts"
import { verificationTimeoutDefaults } from "../../src/runner/verification-timeout.ts"
import { validProposal } from "../proposal.ts"
import { PlanInput } from "../../src/runner/schema.ts"

useRuntimeFixtureCleanup()

test("tasking a stored plan binds its creator worktree and defaults from that feature HEAD", async () => {
  const f = fixture({ shared: true, startOnly: true, delayed: true })
  const home = join(`${f.root}.worktrees`, "stored-plan")
  mkdirSync(`${f.root}.worktrees`, { recursive: true })
  git(f.root, ["worktree", "add", "-b", "feature/stored-plan", home, f.base])
  writeFileSync(join(home, "feature-marker.txt"), "stored-plan feature\n")
  git(home, ["add", "feature-marker.txt"])
  git(home, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "stored-plan feature base",
  ])
  const featureHead = git(home, ["rev-parse", "HEAD"])
  const owner = f.sessions.get("owner")!
  owner.directory = home

  const planning = new PlanningStore(f.repository)
  const planningID = crypto.randomUUID()
  planning.createPlanning({
    id: planningID,
    projectKey: "project",
    projectDirectory: f.root,
    sessionId: owner.id,
    title: "Task the feature plan",
    createdAt: 1,
    updatedAt: 1,
  })
  const body = PlanningBody.parse({
    title: "Task the feature plan",
    ask: "Implement the requested feature from this worktree.",
    plan: {
      objective: "Complete the stored feature plan.",
      workspaceMode: "shared",
      verification: [{ id: "combined", command: "test -f feature-marker.txt" }],
      acceptance: [{ id: "plan", assertion: "The feature is complete.", evidence: [] }],
    },
    tasks: [{ draftID: "feature-task", proposal: validProposal() }],
  })
  planning.appendRevision(planningID, undefined, body, validateBody(body), fieldHashes(body))

  const tasker = new PlanTasker({
    store: planning,
    projectID: "project",
    submitTask: taskSubmitter(
      {
        location: {
          directory: f.root,
          project: { id: "project", canonical: f.root },
        } as never,
      },
      f.repository,
      verificationTimeoutDefaults(),
    ),
    submitPlan: (input, sessionID, beforeCommit) =>
      submitPlanReceipt(f.runtime, undefined, input, sessionID, beforeCommit),
    headCommit: async (sessionID) =>
      (await f.runtime.creatorPlanWorkspace(sessionID)).observation.head,
    cancelReviews: async () => {},
    timeoutDefaults: verificationTimeoutDefaults(),
  })
  const result = await tasker.call(PlanTaskInput.parse({ planningID }))
  expect(result.status).toBe("tasked")
  if (result.status !== "tasked") throw new Error("Stored plan was not tasked")

  const plan = f.store.plan(result.planID)!
  expect(planning.planning(planningID)?.state).toBe("tasked")
  expect(planning.planning(planningID)?.taskedPlanId).toBe(result.planID)
  const saved = PlanInput.parse(JSON.parse(plan.body))
  expect(saved.baseCommit).toBe(featureHead)
  expect(saved.home).toMatchObject({
    directory: home,
    branch: "feature/stored-plan",
    sourceHead: featureHead,
    sourceMode: "home-head",
    creatorSessionID: owner.id,
  })
  expect(f.repository.projectDirectory).toBe(f.root)
  expect(f.store.repository.get(result.tasks[0]!.taskID)?.provenance.workspaceDirectory).toBe(
    f.root,
  )
})
