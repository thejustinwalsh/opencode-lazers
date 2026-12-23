/**
 * Reports OpenCode canary results as GitHub issues for
 * .github/workflows/opencode-canary.yml.
 *
 * - `bun scripts/canary-report.ts failure <version>` opens the issue for a
 *   failing OpenCode version, or updates it when the failing checks change.
 * - `bun scripts/canary-report.ts recovered <version>` closes every open
 *   canary issue with the passing version.
 *
 * Requires GH_TOKEN, GH_REPO and CANARY_RUN_URL from the workflow.
 */

type Issue = { number: number; title: string; body: string; assignees: { login: string }[] }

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
    "number,title,body,assignees",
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
  const assignee = process.env.CANARY_ASSIGNEE
  const result = Bun.spawnSync(
    [
      "gh",
      "run",
      "view",
      process.env.GITHUB_RUN_ID!,
      "--json",
      "jobs",
      "--jq",
      '.jobs[] | select(.conclusion=="failure" or .conclusion=="timed_out") | "- " + .name + ": " + ([.steps[] | select(.conclusion=="failure") | .name] | join(", "))',
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const failures = result.stdout.toString().trim() || "Check the workflow log for the failed job."
  console.error(
    "::error::OpenCode " + version + " compatibility failed. " + failures.replaceAll("\n", " "),
  )
  const body = [
    "OpenCode " + version + " compatibility checks failed.",
    failures,
    "",
    runLine().trim(),
    checkedLine().trim(),
    "A successful full canary closes this issue.",
  ].join("\n")
  if (existing) {
    const id = String(existing.number)
    if (assignee && !existing.assignees.some((a) => a.login === assignee))
      gh(["issue", "edit", id, "--add-assignee", assignee])
    if (!existing.body.includes(failures)) {
      gh(["issue", "edit", id, "--body", body])
      gh([
        "issue",
        "comment",
        id,
        "--body",
        "Failing checks changed.\n" + failures + "\n" + runLine(),
      ])
    }
    return
  }
  console.log(
    gh([
      "issue",
      "create",
      "--title",
      title,
      "--body",
      body,
      ...(assignee ? ["--assignee", assignee] : []),
    ]),
  )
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
