import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AuditHistory } from "../../src/audit/history.ts"
import {
  CODE_REVIEW_CONTRACT_VERSION,
  type CodeReviewComparison,
  type CodeReviewSourceIdentity,
} from "../../src/code-review/contract.ts"
import { CodeReviewStore } from "../../src/code-review/comparisons/store.ts"
import { CodeReviewDiscussionStore } from "../../src/code-review/discussions/store.ts"
import type { CodeReviewAnchor } from "../../src/code-review/discussions/contract.ts"
import { CodeReviewIntegrationStore } from "../../src/code-review/integrations/store.ts"
import { CodeReviewSymbolStore } from "../../src/code-review/symbols/store.ts"
import { TaskRepository } from "../../src/storage.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { ModelMappingStore } from "../../src/models/mapping-store.ts"
import { projectSettings, setProjectSetting } from "../../src/projects/settings.ts"
import { prepareDatabase } from "../../src/core/load.ts"
import { validProposal } from "../proposal.ts"

test("current pre-release Review records survive repeat startup and fixture workspace removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "lazers-pre-release-review-"))
  try {
    const projectDirectory = join(root, "project")
    const dataDirectory = join(root, "data")
    const workspaceDirectory = join(root, "retired-workspace")
    mkdirSync(projectDirectory)
    mkdirSync(dataDirectory)
    mkdirSync(workspaceDirectory)
    const repository = new TaskRepository(join(dataDirectory, "tasks.sqlite"), projectDirectory)
    const taskID = "75000000-0000-4000-8000-000000000001"
    const attemptID = "77000000-0000-4000-8000-000000000001"
    const comparisonID = "8".repeat(64)
    const blobID = "9".repeat(64)
    const threadID = "78000000-0000-4000-8000-000000000001"
    const integrationID = "79000000-0000-4000-8000-000000000001"
    const symbolIndexID = "a".repeat(64)
    const content = new TextEncoder().encode("export const pinned = true\n")
    const route = { providerID: "openai", id: "gpt-4o-mini", variant: "high" }
    const proposal = validProposal()
    proposal.objective = "Retain a current pre-release Review comparison"
    const task = repository.insert({
      schemaVersion: 1,
      id: taskID,
      revision: 1,
      status: "submitted",
      createdAt: "2026-11-28T00:00:00.000Z",
      provenance: {
        projectID: "pre-release-review-project",
        projectDirectory,
        workspaceDirectory,
        sessionID: "ses-pre-release-architect",
        startingRevision: { kind: "git", commit: "b".repeat(40) },
      },
      proposal,
    })
    const runner = new RunnerStore(repository)
    const { planID } = runner.submit(
      {
        requestID: "pre-release-integrated-plan",
        objective: "Preserve an already integrated plan",
        draft: true,
        baseCommit: "b".repeat(40),
        workerModel: route,
        nodes: [{ taskID, revision: 1 }],
        dependencies: [],
        integrationOrder: [taskID],
        verification: proposal.verification,
        acceptance: proposal.acceptance,
      },
      "ses-pre-release-architect",
    )
    runner.atomic((db) => {
      db.query(
        "UPDATE runner_plans SET state='integrated',model=?,artifact=?,version=version+1 WHERE id=?",
      ).run(JSON.stringify(route), "c".repeat(40), planID)
      db.query(
        "UPDATE runner_nodes SET state='accepted',artifact=?,version=version+1 WHERE plan_id=?",
      ).run("c".repeat(40), planID)
      db.query(
        `INSERT INTO runner_attempts(
        id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,
        base_commit,artifact,policy,state,started_at,token_count,tool_count,retry_count,cost
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'accepted',?,?,?,?,?)`,
      ).run(
        attemptID,
        planID,
        projectDirectory,
        taskID,
        1,
        "ses-pre-release-worker",
        "msg-pre-release-worker",
        workspaceDirectory,
        "b".repeat(40),
        "c".repeat(40),
        JSON.stringify({ agent: "lazers-implementor", model: route }),
        1795843200000,
        250,
        2,
        0,
        null,
      )
    })

    const comparison: CodeReviewComparison = {
      identity: {
        version: CODE_REVIEW_CONTRACT_VERSION,
        comparisonID,
        projectID: "pre-release-review-project",
        taskID,
        planID,
        attemptID,
        mode: "attempt",
        baseRevision: "b".repeat(40),
        headRevision: "c".repeat(40),
        snapshotID: null,
        capturedAt: 1795843200000,
        attribution: "committed",
      },
      available: true,
      unavailableReason: null,
      fileCount: 1,
      changedCount: 1,
      sides: ["head"],
      sourceName: "codeReview.files",
      taskReference: repository.referenceFor(taskID)!,
      taskTitle: task.proposal.objective,
      planContext: null,
    }
    const comparisons = new CodeReviewStore(repository)
    comparisons.persist(
      comparison,
      [
        {
          side: "head",
          path: "src/pinned.ts",
          mode: "100644",
          objectID: blobID,
          size: content.byteLength,
          kind: "text",
          status: "added",
          changed: true,
          hunks: [{ baseStart: 0, baseEnd: 0, headStart: 1, headEnd: 1 }],
          attributionTaskIDs: [taskID],
        },
      ],
      [{ id: blobID, content }],
    )

    const source: CodeReviewSourceIdentity = {
      version: CODE_REVIEW_CONTRACT_VERSION,
      projectID: comparison.identity.projectID,
      taskID,
      planID,
      attemptID,
      comparisonID,
      mode: "attempt" as const,
      side: "head" as const,
      path: "src/pinned.ts",
      revision: "c".repeat(40),
    }
    const symbols = new CodeReviewSymbolStore(repository)
    symbols.writeIndex({
      indexID: symbolIndexID,
      source,
      producerVersion: "fixture-symbol-producer/1",
      state: "parsed",
      facts: [
        {
          symbol: {
            id: "1".repeat(64),
            name: "pinned",
            qualifiedName: "pinned",
            kind: "function",
            range: { startLine: 1, startCol: 0, endLine: 1, endCol: 27 },
            signature: "pinned()",
            parent: null,
            contentHash: "2".repeat(64),
            textHash: "3".repeat(64),
          },
          occurrence: 0,
          ownHash: "4".repeat(64),
          shapeHash: "5".repeat(64),
          signatureHash: null,
          ownTextHash: "6".repeat(64),
        },
      ],
    })

    const discussions = new CodeReviewDiscussionStore(repository, () => 1795843200000)
    const anchor: CodeReviewAnchor = {
      id: "7a000000-0000-4000-8000-000000000001",
      source,
      range: { startLine: 1, endLine: 1, startCol: 0, endCol: 27 },
      excerpt: "export const pinned = true",
      createdAt: 1795843200000,
    }
    const thread = discussions.createThread({
      threadID,
      sessionID: "ses-pre-release-reviewer",
      requestID: "pre-release-thread",
      payload: { anchor },
      anchor,
      comment: "Keep the pinned source available after startup.",
    })
    discussions.appendComment({
      threadID,
      sessionID: "ses-pre-release-reviewer",
      requestID: "pre-release-follow-up",
      payload: { body: "The discussion history is authoritative." },
      body: "The discussion history is authoritative.",
    })

    const integration = {
      id: integrationID,
      target: null,
      taskID,
      planID,
      attemptID,
      sourceBaseRevision: "b".repeat(40),
      sourceArtifactRevision: "c".repeat(40),
      sourceWorkspaceID: workspaceDirectory,
      targetBeforeRevision: "b".repeat(40),
      targetAfterRevision: "c".repeat(40),
      landedCommits: ["c".repeat(40)],
      proofID: "legacy-integration-proof",
      lineage: "proven" as const,
      batch: null,
      createdAt: 1795843200000,
    }
    const integrations = new CodeReviewIntegrationStore(repository)
    repository.atomic((db) => integrations.recordIntegrationIn(db, integration, comparisonID))

    const history = new AuditHistory(repository)
    const auditStart = history.start(
      { requestID: "pre-release-audit", workspace: projectDirectory, taskID },
      { sessionID: "ses-pre-release-auditor", agent: "auditor" },
    )
    const auditReport = {
      summary: { totalFlags: 1 },
      findings: [{ findingID: "review-fixture-finding", path: "src/pinned.ts", line: 1 }],
    }
    history.section(auditStart.run.runID, "fallow", auditReport)
    history.finish(auditStart.run.runID, undefined, 1795843201000)

    const mappings = new ModelMappingStore(repository)
    const mapping = mappings.overwrite({
      target: { scope: "project" },
      persona: "systems",
      route,
    })
    if (mapping.status !== "updated") throw new Error("Expected a project model mapping")
    setProjectSetting(repository, "pre-release-review-project", "limit", 5)
    repository.close()

    for (let startup = 0; startup < 2; startup++) {
      const prepared = await prepareDatabase({
        dataDirectory,
        projectDirectory,
        projectID: "pre-release-review-project",
        options: {},
      })
      try {
        const upgraded = prepared.repository
        const upgradedComparisons = new CodeReviewStore(upgraded)
        const upgradedSymbols = new CodeReviewSymbolStore(upgraded)
        const upgradedDiscussions = new CodeReviewDiscussionStore(upgraded)
        const upgradedIntegrations = new CodeReviewIntegrationStore(upgraded)
        const upgradedHistory = new AuditHistory(upgraded)
        const upgradedRunner = new RunnerStore(upgraded)
        expect(upgraded.get(taskID)?.id).toBe(taskID)
        expect(upgradedRunner.plan(planID)?.state).toBe("integrated")
        expect(upgradedRunner.attempts(planID)).toContainEqual(
          expect.objectContaining({
            id: attemptID,
            task_id: taskID,
            session_id: "ses-pre-release-worker",
            message_id: "msg-pre-release-worker",
            workspace: workspaceDirectory,
            policy: JSON.stringify({ agent: "lazers-implementor", model: route }),
          }),
        )
        expect(upgradedComparisons.comparison(comparisonID)).toEqual(comparison)
        expect(upgradedComparisons.file(comparisonID, "head", "src/pinned.ts")).toMatchObject({
          objectID: blobID,
          size: content.byteLength,
          attributionTaskIDs: [taskID],
        })
        expect(Array.from(upgradedComparisons.blob(blobID)!)).toEqual(Array.from(content))
        expect(upgradedSymbols.indexFacts(symbolIndexID)).toMatchObject([
          {
            symbol: { id: "1".repeat(64), name: "pinned" },
            occurrence: 0,
            ownHash: "4".repeat(64),
          },
        ])
        expect(upgradedDiscussions.thread(threadID)).toEqual(thread)
        expect(
          upgradedDiscussions
            .latestComments(threadID, 10)
            .comments.map((comment) => comment.body)
            .sort(),
        ).toEqual(
          [
            "Keep the pinned source available after startup.",
            "The discussion history is authoritative.",
          ].sort(),
        )
        expect(upgradedIntegrations.integrationForComparison(taskID, comparisonID)).toEqual(
          integration,
        )
        expect(upgradedHistory.sections(auditStart.run.runID)).toEqual([
          expect.objectContaining({ analysis: "fallow", report: auditReport, error: null }),
        ])
        expect(upgradedHistory.get(auditStart.run.runID)).toMatchObject({
          taskID,
          sessionID: "ses-pre-release-auditor",
        })
        expect(upgraded.get(taskID)?.proposal.objective).toBe(proposal.objective)
        expect(upgradedComparisons.comparison(comparisonID)?.identity.attemptID).toBe(attemptID)
        expect(new ModelMappingStore(upgraded).current({ scope: "project" }, "systems")).toEqual(
          mapping.mapping,
        )
        expect(projectSettings(upgraded, "pre-release-review-project").limit).toBe(5)
        expect(upgraded.schemaDrift()).toMatchObject({ missingTables: [], generationDrift: [] })
      } finally {
        prepared.close()
      }
      // This is an owned synthetic directory, not a registered native worktree.
      rmSync(workspaceDirectory, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
