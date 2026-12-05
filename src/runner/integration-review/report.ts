import { gitAsync } from "../artifacts.ts"
import { commitResolves, isAncestorAsync } from "../integration/git.ts"
import type { IntegrationReviewRecord, IntegrationReviewReport } from "./contract.ts"

/** Findings and fixes are cumulative: a round that only reruns checks keeps what came before. */
export function mergeReviewReport(
  previous: IntegrationReviewReport | null,
  report: IntegrationReviewReport,
): IntegrationReviewReport {
  return {
    ...report,
    findings: [
      ...new Map(
        [...(previous?.findings ?? []), ...report.findings].map((item) => [item.id, item]),
      ).values(),
    ],
    fixes: [
      ...new Map(
        [...(previous?.fixes ?? []), ...report.fixes].map((item) => [item.commit, item]),
      ).values(),
    ],
  }
}

function coverageProblems(record: IntegrationReviewRecord, report: IntegrationReviewReport) {
  const { selected, uncertain } = report.coverage
  const omitted = report.coverage.omitted.map(({ id }) => id)
  const reused = new Set(
    report.finalCommit === record.candidateHead
      ? record.checks.filter((check) => check.runtimeReceipt).map((check) => check.id)
      : [],
  )
  const reports = report.checks.map(({ id }) => id)
  const accounted = [...selected, ...omitted, ...uncertain]
  const declared = record.checks.map(({ id }) => id)
  const results = new Map(report.checks.map((check) => [check.id, check]))
  const missing = declared.filter((id) => !accounted.includes(id) && !reused.has(id))
  const unknown = accounted.filter((id) => !declared.includes(id))
  const repeated = accounted.filter((id, index) => accounted.indexOf(id) !== index)
  const unreported = selected.filter((id) => !results.has(id) && !reused.has(id))
  const problems: string[] = []
  if (missing.length) problems.push(`Declared checks are not accounted for: ${missing.join(", ")}`)
  if (unknown.length) problems.push(`Checks were not declared: ${unknown.join(", ")}`)
  if (repeated.length) problems.push(`Checks are covered more than once: ${repeated.join(", ")}`)
  if (unreported.length) problems.push(`Selected checks have no result: ${unreported.join(", ")}`)
  const unresolved = uncertain.filter((id) => !reused.has(id) || reports.includes(id))
  if (unresolved.length) problems.push(`Check coverage is uncertain: ${unresolved.join(", ")}`)
  const covered = (id: string) => selected.includes(id) || reused.has(id)
  for (const taskID of record.taskIDs) {
    const checks = record.checks.filter((check) => check.taskID === taskID)
    if (checks.length && !checks.some(({ id }) => covered(id)))
      problems.push(`Cover at least one declared behavior check for participant ${taskID}`)
  }
  const combined = record.checks.filter(({ scope }) => scope === "combined")
  if (combined.length && !combined.some(({ id }) => covered(id)))
    problems.push("Cover at least one declared combined check")
  return problems
}

async function candidateProblems(
  record: IntegrationReviewRecord,
  report: IntegrationReviewReport,
  workspace: string,
) {
  if (!(await commitResolves(workspace, report.finalCommit)))
    return [`Final commit ${report.finalCommit} does not exist in the review worktree`]
  const problems: string[] = []
  const [head, status] = await Promise.all([
    gitAsync(workspace, ["rev-parse", "--verify", "HEAD"]),
    gitAsync(workspace, ["status", "--porcelain"]),
  ])
  if (head !== report.finalCommit)
    problems.push(`Final commit ${report.finalCommit} is not the review worktree's HEAD ${head}`)
  if (status) problems.push("The review worktree has uncommitted changes")
  if (!(await isAncestorAsync(workspace, record.candidateHead, report.finalCommit)))
    problems.push("The final commit no longer descends from the staged candidate")
  for (const { commit } of report.fixes) {
    // Measured from the staged candidate, so a later round still proves an earlier round's fixes.
    const appended =
      commit !== record.candidateHead &&
      (await commitResolves(workspace, commit)) &&
      (await isAncestorAsync(workspace, record.candidateHead, commit)) &&
      (await isAncestorAsync(workspace, commit, report.finalCommit))
    if (!appended)
      problems.push(`Fix ${commit} is not appended between the candidate and final commit`)
  }
  return problems
}

/** Why a report cannot support landing yet; each reason is stored with it and returned to the Auditor. */
export async function reviewReportProblems(
  record: IntegrationReviewRecord,
  report: IntegrationReviewReport,
) {
  const open = report.findings.filter(({ disposition }) => disposition === "open")
  const failed = report.checks.filter(({ exitCode }) => exitCode !== 0)
  const validation = [
    ...(record.workspace
      ? await candidateProblems(record, report, record.workspace)
      : ["The review has no worktree"]),
    ...coverageProblems(record, report),
    ...(failed.length ? [`Checks failed: ${failed.map(({ id }) => id).join(", ")}`] : []),
  ]
  // An open finding is a valid negative audit verdict. It blocks landing and goes to the decision maker.
  return {
    validation,
    problems: [
      ...validation,
      ...(open.length ? [`Findings are open: ${open.map(({ id }) => id).join(", ")}`] : []),
    ],
  }
}
