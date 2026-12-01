import { expect, test } from "bun:test"
import type { RunnerCheckReceipt } from "../../../src/runner/artifacts.ts"
import { recordRegression } from "../../../src/gambits/evaluation/regression.ts"
import { evaluationPage } from "../../../src/gambits/evaluation/records.ts"
import { deliveryPage } from "../../../src/gambits/delivery/records.ts"
import { fixture } from "../delivery/fixture.ts"

test("regression attribution rejects interrupted, malformed and pre-exposure checks without partial retirement", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  const exposure = deliveryPage(f.repository, f.projectKey)[0]!.receipt
  const check: RunnerCheckReceipt = {
    id: "tests",
    command: "bun test",
    cwd: f.root,
    artifact: "artifact",
    inputIdentity: "input",
    environmentIdentity: "environment",
    exitCode: 1,
    startedAt: exposure.at + 10,
    endedAt: exposure.at + 20,
    stdout: "Signal owner disposed unexpectedly",
    stderr: "",
    timedOut: false,
    aborted: false,
  }
  const invalid: Partial<RunnerCheckReceipt>[] = [
    { exitCode: 0 },
    { exitCode: null },
    { aborted: true },
    { timedOut: true },
    { phasesComplete: false },
    { processCleanup: { state: "uncertain", capability: "direct-child" } },
    { startedAt: exposure.at - 1 },
    { startedAt: Number.NaN },
    { endedAt: Number.NaN },
    { endedAt: check.startedAt - 1 },
  ]
  for (const [index, patch] of invalid.entries()) {
    const evidenceID = `invalid-${index}`
    f.repository.atomic((db) =>
      db
        .query(
          `INSERT INTO runner_evidence
          (id,plan_id,task_id,attempt_id,kind,artifact,body,created_at)
          VALUES(?,?,?,?,'verification','artifact',?,?)`,
        )
        .run(
          evidenceID,
          attempt.plan_id,
          attempt.task_id,
          attempt.id,
          JSON.stringify({ ...check, ...patch }),
          exposure.at + 30,
        ),
    )
    expect(() =>
      recordRegression(
        f.repository,
        {
          projectKey: f.projectKey,
          candidateID: f.candidate.id,
          evidenceID,
          sessionID: "owner",
          reason: "An attributed ownership regression.",
        },
        exposure.at + 40,
      ),
    ).toThrow("settled failed check")
    expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
    expect(evaluationPage(f.repository, f.candidate.id)).toHaveLength(0)
  }
  f.repository.atomic((db) => {
    db.query("UPDATE runner_attempts SET number=2 WHERE id=?").run(attempt.id)
    db.query(
      `INSERT INTO runner_attempts
       (id,plan_id,task_id,number,session_id,message_id,workspace,base_commit,policy,state,started_at)
       VALUES('earlier-attempt',?,?,1,'earlier-session','earlier-input',?,?,?,'failed',?)`,
    ).run(
      attempt.plan_id,
      attempt.task_id,
      attempt.workspace,
      attempt.base_commit,
      attempt.policy,
      exposure.at - 100,
    )
    db.query(
      `INSERT INTO runner_evidence(id,plan_id,task_id,attempt_id,kind,artifact,body,created_at)
       VALUES('earlier-check',?,?,'earlier-attempt','verification','artifact',?,?)`,
    ).run(attempt.plan_id, attempt.task_id, JSON.stringify(check), exposure.at + 30)
  })
  expect(() =>
    recordRegression(
      f.repository,
      {
        projectKey: f.projectKey,
        candidateID: f.candidate.id,
        evidenceID: "earlier-check",
        sessionID: "owner",
        reason: "This belongs to the earlier attempt even though the check ran later.",
      },
      exposure.at + 40,
    ),
  ).toThrow("exposed work")
  expect(f.gambits.candidate(f.candidate.id)?.state).toBe("candidate")
  expect(
    f.repository.read(
      (db) =>
        db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM gambit_regressions").get()!
          .count,
    ),
  ).toBe(0)
})
