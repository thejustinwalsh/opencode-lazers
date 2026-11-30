import { isAncestorAsync, isObjectID } from "../integration/git.ts"
import { gitAsync } from "../artifacts.ts"
import type { IntegrationReviewRecord, IntegrationReviewReport } from "./contract.ts"
import { IntegrationReviewReportSchema } from "./contract.ts"

export type ReviewReportValidation = {
  report: IntegrationReviewReport
  complete: boolean
  state: "report-ready" | "repair-needed"
  reason: string | null
}

export function extractIntegrationReviewReport(text: string): IntegrationReviewReport {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
  const candidates = fenced.map((match) => match[1]!.trim()).reverse()
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1))
  for (const candidate of candidates)
    try {
      return IntegrationReviewReportSchema.parse(JSON.parse(candidate))
    } catch {
      // A later assistant block may hold the final complete report.
    }
  throw new Error(
    "Auditor did not return a complete lazers-integration-review-report/v1 JSON report",
  )
}

function unique(values: readonly string[]) {
  return values.length === new Set(values).size
}

function sameIDs(left: readonly string[], right: readonly string[]) {
  return (
    left.length === right.length &&
    JSON.stringify([...left].toSorted()) === JSON.stringify([...right].toSorted())
  )
}

function coverageSelectionReason(report: IntegrationReviewReport, record: IntegrationReviewRecord) {
  const selected = report.coverage.selected
  const omitted = report.coverage.omitted.map(({ id }) => id)
  const uncertain = report.coverage.uncertain
  if (!unique(selected) || !unique(omitted) || !unique(uncertain))
    return "Coverage selections must not repeat check IDs"
  if (
    new Set([...selected, ...omitted, ...uncertain]).size !==
    selected.length + omitted.length + uncertain.length
  )
    return "Selected, omitted and uncertain checks must be disjoint"
  const accounted = [...selected, ...omitted, ...uncertain]
  if (
    !sameIDs(
      accounted,
      record.checks.map(({ id }) => id),
    )
  )
    return "Report must account for every declared task and combined check"
  return null
}

function selectedResultReason(report: IntegrationReviewReport, record: IntegrationReviewRecord) {
  const selected = report.coverage.selected
  const byID = new Map(record.checks.map((check) => [check.id, check]))
  if (
    report.checks.length !== selected.length ||
    !sameIDs(
      report.checks.map(({ id }) => id),
      selected,
    )
  )
    return "Report results must match every selected check exactly once"
  for (const check of report.checks) {
    const expected = byID.get(check.id)
    if (!expected || check.command !== expected.command)
      return `Check ${check.id} does not match its declared command`
    if (check.result === "passed" ? check.exitCode !== 0 : check.exitCode === 0)
      return `Check ${check.id} has an inconsistent result and exit code`
  }
  return null
}

function declaredCoverageReason(report: IntegrationReviewReport, record: IntegrationReviewRecord) {
  const declared = new Set(record.checks.map(({ id }) => id))
  for (const entry of report.coverage.omitted)
    if (!declared.has(entry.id)) return `Omitted check ${entry.id} was not declared`
  for (const id of report.coverage.uncertain)
    if (!declared.has(id)) return `Uncertain check ${id} was not declared`
  return null
}

function participantCoverageReason(
  report: IntegrationReviewReport,
  record: IntegrationReviewRecord,
) {
  const selected = report.coverage.selected
  for (const taskID of record.taskIDs) {
    const taskChecks = record.checks.filter(
      (check) => check.scope === "task" && check.taskID === taskID,
    )
    if (taskChecks.length && !taskChecks.some((check) => selected.includes(check.id)))
      return `Select at least one declared behavior check for participant ${taskID}`
  }
  const combinedChecks = record.checks.filter((check) => check.scope === "combined")
  if (combinedChecks.length && !combinedChecks.some((check) => selected.includes(check.id)))
    return "Select at least one declared combined check"
  return null
}

function checkReason(report: IntegrationReviewReport, record: IntegrationReviewRecord) {
  return (
    coverageSelectionReason(report, record) ??
    selectedResultReason(report, record) ??
    declaredCoverageReason(report, record) ??
    participantCoverageReason(report, record)
  )
}

function findingReason(report: IntegrationReviewReport) {
  if (!unique(report.findings.map(({ id }) => id))) return "Finding IDs must be unique"
  if (!unique(report.fixes.map(({ commit }) => commit))) return "Fix commits must be unique"
  if (report.fixes.some(({ paths }) => !unique(paths))) return "Fix paths must be unique per commit"
  const findingIDs = new Set(report.findings.map(({ id }) => id))
  const fixed = new Set(
    report.findings.filter(({ disposition }) => disposition === "fixed").map(({ id }) => id),
  )
  const referenced = new Set(report.fixes.flatMap(({ findingIDs: ids }) => ids))
  for (const id of referenced)
    if (!findingIDs.has(id)) return `Fix references unknown finding ${id}`
  for (const id of fixed)
    if (!referenced.has(id)) return `Fixed finding ${id} has no appended fix commit`
  for (const fix of report.fixes)
    if (!fix.findingIDs.length) return "Every fix commit must identify the finding it addresses"
  return null
}

function candidateMatchesRecord(record: IntegrationReviewRecord, report: IntegrationReviewReport) {
  return (
    report.reviewID === record.id &&
    report.candidate.head === record.reviewedHead &&
    report.candidate.stagedHead === record.candidateHead &&
    report.candidate.targetBaselineHead === record.targetBaselineHead &&
    report.candidate.artifact === record.artifact &&
    report.candidate.targetID === record.targetID &&
    report.candidate.targetBranch === record.targetBranch &&
    sameIDs(report.candidate.taskIDs, record.taskIDs) &&
    JSON.stringify(report.candidate.participants) ===
      JSON.stringify(
        record.participants.map(({ taskID, attemptID, artifact, baseCommit }) => ({
          taskID,
          attemptID,
          artifact,
          baseCommit,
        })),
      )
  )
}

async function validateFinalCandidate(
  record: IntegrationReviewRecord,
  report: IntegrationReviewReport,
  workspace: string,
) {
  const [head, status] = await Promise.all([
    gitAsync(workspace, ["rev-parse", "--verify", "HEAD"]),
    gitAsync(workspace, ["status", "--porcelain"]),
  ])
  if (!isObjectID(head) || report.finalCommit !== head)
    throw new Error("Report finalCommit must equal the review worktree's exact current HEAD")
  if (status)
    throw new Error(
      "Auditor worktree has uncommitted changes; commit the reviewed candidate before reporting",
    )
  if (!(await isAncestorAsync(workspace, record.reviewedHead, head)))
    throw new Error("Auditor final commit rewrote the reviewed candidate history")
  if (!(await isAncestorAsync(workspace, record.candidateHead, head)))
    throw new Error(
      "Auditor final commit no longer descends from the Architect-staged candidate range",
    )
}

async function validateFixCommit(
  record: IntegrationReviewRecord,
  fix: IntegrationReviewReport["fixes"][number],
  head: string,
  workspace: string,
) {
  if (fix.commit === record.reviewedHead)
    throw new Error(`Fix commit ${fix.commit} must be appended after the reviewed candidate`)
  if (!(await isAncestorAsync(workspace, record.reviewedHead, fix.commit)))
    throw new Error(`Fix commit ${fix.commit} does not append to the reviewed candidate`)
  if (!(await isAncestorAsync(workspace, fix.commit, head)))
    throw new Error(`Fix commit ${fix.commit} is not part of the final candidate`)
  const changedPaths = (
    await gitAsync(workspace, [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-z",
      fix.commit,
    ])
  )
    .split("\0")
    .filter(Boolean)
    .toSorted()
  if (
    !changedPaths.length ||
    JSON.stringify(changedPaths) !== JSON.stringify([...fix.paths].toSorted())
  )
    throw new Error(`Fix commit ${fix.commit} paths do not match its actual committed changes`)
}

async function validateFixes(
  record: IntegrationReviewRecord,
  report: IntegrationReviewReport,
  workspace: string,
) {
  for (const fix of report.fixes)
    await validateFixCommit(record, fix, report.finalCommit, workspace)
}

function reportCompletionReason(
  report: IntegrationReviewReport,
  coverageProblem: string | null,
  findingsProblem: string | null,
) {
  const openFindings = report.findings.some(({ disposition }) => disposition === "open")
  const failedChecks = report.checks.some(({ result }) => result === "failed")
  return (
    coverageProblem ??
    findingsProblem ??
    (openFindings
      ? "Auditor reported open findings; repair and re-review the retained candidate"
      : failedChecks
        ? "Auditor reported failed checks; repair and rerun them before Architect judgment"
        : report.coverage.uncertain.length
          ? "Auditor left verification coverage uncertain"
          : null)
  )
}

/** Validate report completeness against the immutable candidate and the live review checkout. */
export async function validateIntegrationReviewReport(
  record: IntegrationReviewRecord,
  report: IntegrationReviewReport,
): Promise<ReviewReportValidation> {
  if (!candidateMatchesRecord(record, report))
    throw new Error("Auditor report does not describe the exact staged candidate and target")

  const coverageProblem = checkReason(report, record)
  const findingsProblem = findingReason(report)
  const workspace = record.workspace
  if (!workspace) throw new Error("Auditor review has no retained native worktree")
  await validateFinalCandidate(record, report, workspace)
  await validateFixes(record, report, workspace)
  for (const commit of [report.finalCommit, ...report.fixes.map(({ commit }) => commit)])
    if (
      !(await gitAsync(workspace, ["cat-file", "-e", `${commit}^{commit}`])
        .then(() => true)
        .catch(() => false))
    )
      throw new Error(`Auditor report references unavailable commit ${commit}`)
  const reason = reportCompletionReason(report, coverageProblem, findingsProblem)
  const complete = reason === null
  return {
    report,
    complete,
    state: complete ? "report-ready" : "repair-needed",
    reason,
  }
}
