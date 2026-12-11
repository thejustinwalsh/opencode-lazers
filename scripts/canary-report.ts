/**
 * Reports OpenCode canary results as GitHub issues for
 * .github/workflows/opencode-canary.yml.
 *
 * - `bun scripts/canary-report.ts failure <version>` opens the issue for a
 *   failing OpenCode version, or comments on the open issue when the same
 *   version keeps failing.
 * - `bun scripts/canary-report.ts recovered <version>` closes every open
 *   canary issue with the passing version.
 *
 * Requires GH_TOKEN, GH_REPO and CANARY_RUN_URL from the workflow.
 */

type Issue = { number: number; title: string }

const TITLE_PREFIX = "Canary failure against OpenCode"

function gh(args: Array<string>): string {
  const result = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" })
  const stdout = result.stdout.toString().trim()
  if (result.exitCode !== 0)
    throw new Error(
      `gh ${args.join(" ")} failed: ${result.stderr.toString().trim() || stdout || `exit ${result.exitCode}`}`,
    )
  return stdout
}

function openCanaryIssues(): Array<Issue> {
  const found = gh([
    "issue",
    "list",
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    "number,title",
    "--search",
    `${TITLE_PREFIX} in:title`,
  ])
  const parsed: Array<Issue> = JSON.parse(found || "[]")
  return parsed.filter((issue) => issue.title.startsWith(TITLE_PREFIX))
}

function runLine(): string {
  const url = process.env.CANARY_RUN_URL
  return url ? `- Run: ${url}\n` : ""
}

function checkedLine(): string {
  return `- Checked: ${new Date().toISOString()}\n`
}

export function reportFailure(version: string): void {
  const title = `${TITLE_PREFIX} ${version}`
  const existing = openCanaryIssues().find((issue) => issue.title === title)
  if (existing) {
    gh([
      "issue",
      "comment",
      String(existing.number),
      "--body",
      `The canary failed again against OpenCode ${version}.\n\n${runLine()}${checkedLine()}`,
    ])
    console.log(`Commented on issue #${existing.number}`)
    return
  }
  const body = [
    `The OpenCode canary failed against **OpenCode ${version}**.`,
    "",
    runLine().trim(),
    checkedLine().trim(),
    "",
    "The canary moves the `@opencode/*` dev pins to `latest`, type-checks, rebuilds the",
    "server and Desktop bundles, and runs the native provider journeys in",
    "`test/native-provider-loop` against the updated host.",
    "",
    "A failure means LAZERS may break for users when this OpenCode version ships.",
    "Triage the run log, fix or document the incompatibility, and close the issue when",
    "it is resolved. A later passing canary closes it automatically.",
  ].join("\n")
  console.log(gh(["issue", "create", "--title", title, "--body", body]))
}

export function reportRecovered(version: string): void {
  for (const issue of openCanaryIssues()) {
    gh([
      "issue",
      "comment",
      String(issue.number),
      "--body",
      `The canary passed against OpenCode ${version}.\n\n${runLine()}${checkedLine()}\nClosing this issue.`,
    ])
    gh(["issue", "close", String(issue.number)])
    console.log(`Closed issue #${issue.number}`)
  }
}

if (import.meta.main) {
  const [mode, rawVersion] = process.argv.slice(2)
  const version = rawVersion?.trim() || "unknown"
  if (mode === "failure") reportFailure(version)
  else if (mode === "recovered") reportRecovered(version)
  else throw new Error(`Unknown canary report mode: ${mode ?? "(missing)"}`)
}
