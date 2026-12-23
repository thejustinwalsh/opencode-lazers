/**
 * Clearance automation for .github/workflows/opencode-canary.yml.
 *
 * The canary moves the @opencode/* pins to the stable Desktop version on a throwaway
 * checkout and runs the full diagnostic set (type-check, both builds, native
 * journeys, full suite) against it. A fully cleared pass is turned into
 * repository state by this script:
 *
 * - `bun scripts/canary-bump.ts plan <version>` computes and prints the
 *   clearance outcome — installed-version equality, latest release tag, the
 *   src/ diff since that tag and the release decision. Read-only
 *   observability; it runs on every cleared run, dispatched PR branches
 *   included.
 * - `bun scripts/canary-bump.ts apply <version>` additionally bumps the
 *   dev+peer pins to the exact cleared version, re-syncs bun.lock, verifies
 *   the frozen install, version equality and the nested-copy guard, commits
 *   under the CI identity and pushes to main. On a NEW clearance (cleared
 *   version != the pin committed on main) with a non-empty src/ diff since
 *   the latest release tag it cuts a fully automated patch release: version
 *   bump + generator changelog note + tag, pushes main and the tag atomically,
 *   dispatches release.yml with publish=true and observes the release run to
 *   completion.
 *
 * Release gating is a single rule: a release fires only on a new clearance
 * AND a non-empty src/ diff between the latest release tag and main. A
 * same-version re-pass pushes nothing and releases nothing; test, CI and
 * workflow-only changes never trigger a release. A failing pass never gets
 * here (the workflow gates these steps on a fully green job).
 *
 * Push mechanics: the pin-bump and release commits are built locally and
 * published with the tag in one ref update. A non-fast-forward rejection fails the run
 * loudly; the next scheduled run re-derives from fresh main. GITHUB_TOKEN
 * pushes never trigger website.yml's Pages deploy, and a GITHUB_TOKEN tag
 * push creates no workflow run — the release run is created by the explicit
 * workflow_dispatch instead (GitHub's documented exception).
 *
 * Requires GH_TOKEN and GH_REPO in apply mode. Clearance commits use the CI
 * identity and do not participate in refs/notes/lazers (the
 * runtime-integration mechanism only).
 */

import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** @opencode packages pinned in devDependencies (exact versions per repo convention). */
export const DEV_PACKAGES = ["ai", "client", "plugin", "schema", "sdk", "server"] as const
/** @opencode packages pinned in peerDependencies. */
export const PEER_PACKAGES = ["client", "plugin", "schema"] as const

/** GitHub Actions commit identity for canary clearance commits. */
export const CI_IDENTITY = {
  name: "github-actions[bot]",
  email: "41898282+github-actions[bot]@users.noreply.github.com",
} as const

/** Git's empty tree: the diff baseline when no release tag exists yet. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

type Manifest = {
  version?: string
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  [key: string]: unknown
}

export type ClearancePlan = {
  clearedVersion: string
  /** The @opencode/server dev pin committed on the checked-out ref (null when absent). */
  currentPin: string | null
  /** Installed @opencode versions, keyed by bare package name. */
  installed: Record<string, string>
  installedEqualCleared: boolean
  latestTag: string | null
  /** src/ files changed between the latest release tag and HEAD. */
  srcChanged: Array<string>
  /** The cleared version differs from the committed pin. */
  newClearance: boolean
  release: boolean
  skipReason: string | null
  nextVersion: string
  nextTag: string
}

/** 0.3.9 -> 0.3.10; anything that is not plain X.Y.Z is refused. */
export function bumpPatchVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) throw Error(`Cannot compute a patch bump for version "${version}"`)
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
}

function requirePin(deps: Record<string, string> | undefined, key: string): void {
  if (!deps?.[key]) throw Error(`package.json is missing the ${key} pin`)
}

/**
 * Rewrites every @opencode dev+peer pin to the exact cleared version, keeping
 * the rest of the manifest (key order included) untouched.
 */
export function rewritePins(manifest: Manifest, version: string): string {
  for (const name of DEV_PACKAGES) requirePin(manifest.devDependencies, `@opencode/${name}`)
  for (const name of PEER_PACKAGES) requirePin(manifest.peerDependencies, `@opencode/${name}`)
  const devDependencies: Record<string, string> = { ...manifest.devDependencies }
  for (const name of DEV_PACKAGES) devDependencies[`@opencode/${name}`] = version
  devDependencies["@opencode/rune-sdk"] = "npm:@opencode/plugin@" + version
  const peerDependencies: Record<string, string> = { ...manifest.peerDependencies }
  for (const name of PEER_PACKAGES) peerDependencies[`@opencode/${name}`] = version
  return `${JSON.stringify({ ...manifest, devDependencies, peerDependencies }, null, 2)}\n`
}

/** Reads the installed versions of the @opencode packages and Rune alias under root. */
export function installedOpencodeVersions(root: string): Record<string, string> {
  const versions: Record<string, string> = {}
  for (const name of [...DEV_PACKAGES, "rune-sdk"]) {
    const manifest = JSON.parse(
      readFileSync(join(root, "node_modules", "@opencode", name, "package.json"), "utf8"),
    )
    versions[name] = manifest.version
  }
  return versions
}

/** Fails loudly unless every installed @opencode package equals the cleared version. */
export function assertInstalledEqualCleared(
  versions: Record<string, string>,
  clearedVersion: string,
): void {
  const mismatched = Object.entries(versions).filter(([, version]) => version !== clearedVersion)
  if (mismatched.length > 0)
    throw Error(
      `Installed @opencode packages do not equal the cleared version ${clearedVersion}: ` +
        mismatched.map(([name, version]) => `@opencode/${name}@${version}`).join(", "),
    )
}

export function git(repoDir: string, args: Array<string>): string {
  const result = Bun.spawnSync(["git", "-C", repoDir, ...args], { stderr: "pipe" })
  if (result.exitCode !== 0)
    throw Error(
      `${redactGitSecret(`git ${args.join(" ")}`)} failed: ` +
        redactGitSecret(result.stderr.toString().trim()),
    )
  return result.stdout.toString().trim()
}

function redactGitSecret(value: string): string {
  return value.replace(
    /https:\/\/x-access-token:[^@\s]+@github\.com/gi,
    "https://x-access-token:[REDACTED]@github.com",
  )
}

/** Publishes the release commit and its tag as one retry-safe, non-forced ref update. */
export function pushReleaseRefs(repoDir: string, remote: string, tag: string): void {
  git(repoDir, ["push", "--atomic", remote, "HEAD:refs/heads/main", `refs/tags/${tag}`])
}

/** The newest v* tag reachable from HEAD, or null when the repo has none. */
export function latestReleaseTag(repoDir: string): string | null {
  const result = Bun.spawnSync(
    ["git", "-C", repoDir, "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"],
    { stderr: "pipe" },
  )
  if (result.exitCode !== 0) return null
  return result.stdout.toString().trim() || null
}

/** src/ paths changed between baseline and HEAD. */
export function srcChangesSince(repoDir: string, baseline: string): Array<string> {
  const changed = git(repoDir, ["diff", "--name-only", baseline, "HEAD", "--", "src/"])
  return changed ? changed.split("\n") : []
}

function committedManifest(repoDir: string): Manifest {
  return JSON.parse(git(repoDir, ["show", "HEAD:package.json"]))
}

/**
 * Computes the clearance outcome for the checked-out repository. The
 * committed pin comes from HEAD because prepare rewrites the working manifest.
 */
export function computeClearancePlan(repoDir: string, clearedVersion: string): ClearancePlan {
  const committed = committedManifest(repoDir)
  const currentPin = committed.devDependencies?.["@opencode/server"] ?? null
  const installed = installedOpencodeVersions(repoDir)
  const installedEqualCleared = Object.values(installed).every(
    (version) => version === clearedVersion,
  )
  const latestTag = latestReleaseTag(repoDir)
  const srcChanged = srcChangesSince(repoDir, latestTag ?? EMPTY_TREE)
  const newClearance = currentPin !== clearedVersion
  const version = committed.version
  if (!version) throw Error("package.json has no version to bump")
  const nextVersion = bumpPatchVersion(version)
  const release = newClearance && srcChanged.length > 0
  const skipReason = release
    ? null
    : newClearance
      ? `no src/ changes since ${latestTag ?? "the beginning of history"}`
      : `the committed pins already match the cleared version ${clearedVersion}`
  return {
    clearedVersion,
    currentPin,
    installed,
    installedEqualCleared,
    latestTag,
    srcChanged,
    newClearance,
    release,
    skipReason,
    nextVersion,
    nextTag: `v${nextVersion}`,
  }
}

/** The human-readable outcome printed by `plan` and `apply` and logged to the step summary. */
export function renderPlan(plan: ClearancePlan): string {
  const installed = Object.entries(plan.installed)
    .map(([name, version]) => `@opencode/${name}@${version}`)
    .join(" ")
  return [
    `Cleared version: ${plan.clearedVersion}`,
    `Committed pin: ${plan.currentPin ?? "(none)"}`,
    `Installed packages: ${installed}`,
    `Installed versions equal the cleared version: ${plan.installedEqualCleared ? "yes" : "NO"}`,
    `Latest release tag: ${plan.latestTag ?? "(none)"}`,
    `src/ changes since the latest tag: ${plan.srcChanged.length}`,
    `New clearance: ${plan.newClearance ? "yes" : "no"}`,
    `Release decision: ${plan.release ? `cut ${plan.nextTag}` : `skip (${plan.skipReason})`}`,
  ].join("\n")
}

function run(command: Array<string>, cwd: string): void {
  const result = Bun.spawnSync(command, { cwd, stderr: "pipe", stdout: "pipe" })
  if (result.exitCode !== 0)
    throw Error(
      `${command.join(" ")} failed: ` +
        `${result.stderr.toString().trim() || result.stdout.toString().trim() || `exit ${result.exitCode}`}`,
    )
}

/** Nested @opencode copies break instanceof identity across the packages; there must be none. */
export function nestedOpencodeCopies(root: string): Array<string> {
  // Mirrors the canary workflow's guard: the start path is relative to root, so the
  // hoisted tree itself never matches the pattern (no leading slash before
  // "node_modules"); only copies nested under a package report.
  const result = Bun.spawnSync(
    ["find", join("node_modules", "@opencode"), "-type", "d", "-path", "*/node_modules/@opencode"],
    { cwd: root, stderr: "pipe" },
  )
  if (result.exitCode !== 0) throw Error(`find failed: ${result.stderr.toString().trim()}`)
  return result.stdout.toString().split("\n").filter(Boolean)
}

function pushUrl(): string {
  const token = process.env.GH_TOKEN
  const repo = process.env.GH_REPO
  if (!token || !repo) throw Error("GH_TOKEN and GH_REPO must be set to push clearance commits")
  return `https://x-access-token:${token}@github.com/${repo}.git`
}

function gh(args: Array<string>, input?: string): string {
  const result = Bun.spawnSync(["gh", ...args], {
    stderr: "pipe",
    stdin: input === undefined ? undefined : Buffer.from(input),
  })
  if (result.exitCode !== 0)
    throw Error(`gh ${args.join(" ")} failed: ${result.stderr.toString().trim()}`)
  return result.stdout.toString().trim()
}

export function workflowDispatchRequest(
  tag: string,
  repository: string,
): {
  args: Array<string>
  input: string
} {
  if (!/^[^/]+\/[^/]+$/.test(repository)) throw Error("GH_REPO must be OWNER/REPO")
  return {
    args: [
      "api",
      "-H",
      "X-GitHub-Api-Version: 2026-03-10",
      "--method",
      "POST",
      `repos/${repository}/actions/workflows/release.yml/dispatches`,
      "--input",
      "-",
    ],
    input: JSON.stringify({ ref: "main", inputs: { version: tag, publish: true } }),
  }
}

export function dispatchedWorkflowRunID(response: string): number {
  const parsed: unknown = JSON.parse(response)
  const runID =
    typeof parsed === "object" && parsed !== null && "workflow_run_id" in parsed
      ? parsed.workflow_run_id
      : undefined
  if (typeof runID !== "number" || !Number.isSafeInteger(runID) || runID <= 0)
    throw Error("GitHub workflow dispatch response omitted a valid workflow_run_id")
  return runID
}

/** GitHub's REST dispatch response identifies this exact run, without run-list races. */
function dispatchRelease(tag: string): number {
  const repository = process.env.GH_REPO
  if (!repository) throw Error("GH_REPO must be set to dispatch release workflows")
  const request = workflowDispatchRequest(tag, repository)
  return dispatchedWorkflowRunID(gh(request.args, request.input))
}

/**
 * Observes the dispatched release run to completion. A failed release run
 * fails here as the loud alarm for a dangling tag (re-dispatching release.yml
 * is the documented safe recovery).
 */
async function observeReleaseRun(runId: number, tag: string): Promise<void> {
  const completionDeadline = Date.now() + 45 * 60_000
  for (;;) {
    if (Date.now() > completionDeadline)
      throw Error(`The release run for ${tag} did not complete within the observation window`)
    const observed = JSON.parse(
      gh(["run", "view", String(runId), "--json", "status,conclusion"]),
    ) as { status: string; conclusion: string | null }
    if (observed.status !== "completed") {
      await Bun.sleep(15_000)
      continue
    }
    if (observed.conclusion !== "success")
      throw Error(
        `The dispatched release run for ${tag} concluded ` +
          `${observed.conclusion ?? "unknown"}; the tag is pushed but the release is not. ` +
          "Re-dispatch release.yml to retry (existing published archives are reused).",
      )
    console.log(`The release run for ${tag} succeeded`)
    return
  }
}

async function dispatchAndObserveRelease(tag: string): Promise<void> {
  const runId = dispatchRelease(tag)
  console.log(`Dispatched release.yml for ${tag} (run ${runId})`)
  await observeReleaseRun(runId, tag)
}

/** Applies a cleared pass: pin bump always (when new), release only when gated in. */
export async function applyClearance(repoDir: string, clearedVersion: string): Promise<void> {
  const plan = computeClearancePlan(repoDir, clearedVersion)
  console.log(renderPlan(plan))
  assertInstalledEqualCleared(plan.installed, clearedVersion)
  if (!plan.newClearance) {
    console.log("The committed pins already match the cleared version; nothing to push.")
    return
  }
  git(repoDir, ["config", "user.name", CI_IDENTITY.name])
  git(repoDir, ["config", "user.email", CI_IDENTITY.email])
  const manifestPath = join(repoDir, "package.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  writeFileSync(manifestPath, rewritePins(manifest, clearedVersion))
  run([process.execPath, "install"], repoDir)
  run([process.execPath, "install", "--frozen-lockfile"], repoDir)
  assertInstalledEqualCleared(installedOpencodeVersions(repoDir), clearedVersion)
  const nested = nestedOpencodeCopies(repoDir)
  if (nested.length > 0)
    throw Error(`nested @opencode copies remain after the pin bump:\n${nested.join("\n")}`)
  git(repoDir, ["add", "package.json", "bun.lock"])
  git(repoDir, ["commit", "-m", `chore(canary): bump @opencode pins to ${clearedVersion}`])
  if (!plan.release) {
    git(repoDir, ["push", pushUrl(), "HEAD:main"])
    console.log(`Pushed the pin bump to main. Release skipped: ${plan.skipReason}`)
    return
  }
  const pinned = JSON.parse(readFileSync(manifestPath, "utf8"))
  pinned.version = plan.nextVersion
  writeFileSync(manifestPath, `${JSON.stringify(pinned, null, 2)}\n`)
  run(
    [
      process.execPath,
      join(repoDir, "scripts", "release-notes.ts"),
      plan.nextTag,
      join(repoDir, "docs", "releases", `${plan.nextVersion}.md`),
      "HEAD",
    ],
    repoDir,
  )
  git(repoDir, ["add", "package.json", `docs/releases/${plan.nextVersion}.md`])
  git(repoDir, ["commit", "-m", `chore(release): prepare LAZERS ${plan.nextVersion}`])
  git(repoDir, ["tag", "-a", plan.nextTag, "-m", `LAZERS ${plan.nextVersion}`])
  pushReleaseRefs(repoDir, pushUrl(), plan.nextTag)
  await dispatchAndObserveRelease(plan.nextTag)
  console.log(`Cut ${plan.nextTag} from the cleared OpenCode ${clearedVersion} pass`)
}

if (import.meta.main) {
  const [mode, rawVersion] = process.argv.slice(2)
  const version = rawVersion?.trim() ?? ""
  if (mode !== "prepare" && mode !== "plan" && mode !== "apply")
    throw Error("Usage: bun scripts/canary-bump.ts prepare|plan|apply MAJOR.MINOR.PATCH")
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version))
    throw Error("Usage: bun scripts/canary-bump.ts prepare|plan|apply MAJOR.MINOR.PATCH")
  const repoDir = process.cwd()
  if (mode === "prepare") {
    writeFileSync(
      "package.json",
      rewritePins(JSON.parse(readFileSync("package.json", "utf8")), version),
    )
  } else if (mode === "plan") {
    const plan = computeClearancePlan(repoDir, version)
    console.log(renderPlan(plan))
    assertInstalledEqualCleared(plan.installed, version)
  } else {
    await applyClearance(repoDir, version)
  }
}
