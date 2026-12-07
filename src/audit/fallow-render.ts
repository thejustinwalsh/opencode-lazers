import type { FallowDisposition, FallowFinding, FallowPackage } from "./contract.ts"
import { contextOf, errorsOf, needsRepair, warningsOf } from "./audit-findings.ts"

/**
 * The one renderer of a `FallowPackage` into text: the repair prompt, the Architect notice and
 * the `lz-fallow-audit` summary all come from here. It reads typed fields only.
 */

function location(finding: FallowFinding): string {
  return finding.endLine
    ? `${finding.file}:${finding.line}-${finding.endLine}`
    : `${finding.file}:${finding.line}`
}

/** `complexity src/a.ts:12 \`fn\` cognitive 31 (limit 15), was 12.` */
export function findingLine(finding: FallowFinding): string {
  const symbol = finding.symbol && finding.class !== "diff-risk" ? ` \`${finding.symbol}\`` : ""
  const exemption = finding.gateExemption ? ` [${finding.gateExemption}: never fails]` : ""
  const estimated = finding.estimatedCrap ? " [CRAP estimated]" : ""
  const waived = finding.suppression
    ? ` [suppresses ${finding.suppression.kinds.join(", ") || "everything"}; ${finding.suppression.reason ? `reason: ${finding.suppression.reason}` : "NO REASON GIVEN"}]`
    : ""
  const related = (finding.relatedLocations ?? []).map((item) =>
    item.endLine ? `${item.file}:${item.line}-${item.endLine}` : `${item.file}:${item.line}`,
  )
  const locations = related.length ? ` [related: ${related.join(", ")}]` : ""
  return `${finding.rule} ${location(finding)}${symbol} ${finding.message}${exemption}${estimated}${waived}${locations}`
}

function numbered(findings: readonly FallowFinding[], start: number) {
  return findings.map(
    (finding, index) =>
      `${start + index}. ${findingLine(finding)}${finding.suggestion ? `\n   ${finding.suggestion}` : ""}`,
  )
}

function waiver(findings: readonly FallowFinding[]): string {
  const comments = [...new Set(findings.flatMap((f) => (f.suppress ? [f.suppress.comment] : [])))]
  if (comments.length === 0) return ""
  const shown = comments.map((comment) => `\`${comment} -- <reason>\``)
  const ahead = [
    ...new Set(
      findings.flatMap((f) => (f.class === "dead-code" && f.suppress ? [f.suppress.comment] : [])),
    ),
  ]
  // Code added deliberately ahead of the task that will use it carries the comment, naming that task.
  const aheadText = ahead.length
    ? ` Code you add deliberately ahead of the task that will use it takes the comment with the consumer named: ${ahead
        .map((comment) => `\`${comment} -- consumed by <task reference>\``)
        .join(" or ")}; the Architect reads every such reason.`
    : ""
  return `To waive any other finding on purpose, only when the Architect says so: ${shown.join(" or ")}.${aheadText}`
}

function summaryLine(pkg: FallowPackage): string {
  const { errors, warnings, inherited } = pkg.summary
  return `Fallow audit verdict ${pkg.verdict}: ${errors} error${errors === 1 ? "" : "s"} and ${warnings} warning${warnings === 1 ? "" : "s"} introduced by this task${inherited ? `, ${inherited} already in the touched files` : ""}.`
}

function notChecked(pkg: FallowPackage): string[] {
  return pkg.config.classesNotChecked.length
    ? [
        `Not checked: ${pkg.config.classesNotChecked.map((c) => `${c.class} (${c.reason})`).join("; ")}.`,
      ]
    : []
}

/**
 * The audit as a repair reads it: errors to fix, warnings to consider (fix, or say in one line why
 * they stay), inherited findings as context.
 */
export function renderRepair(pkg: FallowPackage): string {
  const errors = errorsOf(pkg)
  const warnings = warningsOf(pkg)
  const context = contextOf(pkg)
  const closing = [
    needsRepair(pkg) ? "Fix these inside your write scope." : "Keep any fix in your write scope.",
    "Do not add fallow-ignore comments to hide a finding.",
    waiver([...errors, ...warnings]),
  ]
    .filter(Boolean)
    .join(" ")
  const out = [summaryLine(pkg)]
  if (errors.length) {
    out.push("Errors, fix these:")
    for (const line of numbered(errors, 1)) out.push(line)
  }
  if (warnings.length) {
    out.push("Warnings, consider fixing: fix each, or say in one line why you leave it:")
    for (const line of numbered(warnings, errors.length + 1)) out.push(line)
  }
  if (context.length) {
    out.push(
      `Context, not introduced by this task (${pkg.summary.inherited} in the touched files; do not fix unless you must):`,
    )
    for (const finding of context) out.push(`- ${findingLine(finding)}`)
  }
  out.push(...notChecked(pkg), closing)
  return out.join("\n")
}

/** What the Architect reads about an accepted task: what remained, and what the repair did. */
export function renderNotice(
  pkg: FallowPackage,
  dispositions: readonly FallowDisposition[] | undefined,
  attribution?: (finding: FallowFinding) => string,
): string {
  const lines = [summaryLine(pkg)]
  for (const finding of [...errorsOf(pkg), ...warningsOf(pkg), ...contextOf(pkg)]) {
    const inherited = finding.attribution === "inherited" ? "inherited " : ""
    lines.push(
      `- ${inherited}${finding.severity} ${findingLine(finding)}${attribution?.(finding) ?? ""}`,
    )
    if (finding.suggestion) lines.push(`  ${finding.suggestion}`)
  }
  if (dispositions?.length) {
    const count = (d: FallowDisposition["disposition"]) =>
      dispositions.filter((x) => x.disposition === d).length
    lines.push(
      `After the repair: ${count("fixed")} fixed, ${count("remaining")} remaining, ${count("suppressed")} suppressed.`,
    )
    for (const d of dispositions)
      lines.push(
        `- ${d.severity} ${d.findingID}: ${d.disposition}${
          d.reason
            ? `, reason: ${d.reason}`
            : d.severity === "warn" && d.disposition !== "fixed"
              ? ", no reason stated"
              : ""
        }`,
      )
  }
  lines.push(...notChecked(pkg))
  return lines.join("\n")
}
