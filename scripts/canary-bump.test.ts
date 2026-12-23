import { expect, test, afterEach } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  assertInstalledEqualCleared,
  bumpPatchVersion,
  computeClearancePlan,
  DEV_PACKAGES,
  installedOpencodeVersions,
  latestReleaseTag,
  nestedOpencodeCopies,
  PEER_PACKAGES,
  pushReleaseRefs,
  renderPlan,
  rewritePins,
  srcChangesSince,
  dispatchedWorkflowRunID,
  workflowDispatchRequest,
} from "./canary-bump.ts"

const fixtureDirs: Array<string> = []

afterEach(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function manifestFixture(): Record<string, unknown> {
  return {
    name: "opencode-lazers",
    version: "0.3.5",
    scripts: { test: "bun test" },
    devDependencies: {
      "@opencode/ai": "2.4.2",
      "@opencode/client": "2.4.2",
      "@opencode/plugin": "2.4.2",
      "@opencode/schema": "2.4.2",
      "@opencode/sdk": "2.4.2",
      "@opencode/server": "2.4.2",
      typescript: "5.9.3",
    },
    peerDependencies: {
      "@opencode/client": "2.4.2",
      "@opencode/plugin": "2.4.2",
      "@opencode/schema": "2.4.2",
    },
  }
}

/** A hermetic git repo (empty global config, fixture identity) plus optional files. */
function fixtureRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "canary-bump-"))
  fixtureDirs.push(dir)
  const git = (...args: Array<string>) => {
    const result = Bun.spawnSync(["git", "-C", dir, ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Canary fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Canary fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
      stderr: "pipe",
    })
    if (result.exitCode !== 0) throw Error(result.stderr.toString().trim())
    return result.stdout.toString()
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  git("init")
  git("add", ".")
  git("commit", "-m", "chore: fixture")
  return dir
}

function commitFiles(dir: string, files: Record<string, string>, message: string): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  const result = Bun.spawnSync(["git", "-C", dir, "add", "."], { stderr: "pipe" })
  if (result.exitCode !== 0) throw Error(result.stderr.toString().trim())
  const committed = Bun.spawnSync(["git", "-C", dir, "commit", "-m", message], {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Canary fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Canary fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
    stderr: "pipe",
  })
  if (committed.exitCode !== 0) throw Error(committed.stderr.toString().trim())
}

function tagRepo(dir: string, tag: string): void {
  const result = Bun.spawnSync(["git", "-C", dir, "tag", tag], {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Canary fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Canary fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
    stderr: "pipe",
  })
  if (result.exitCode !== 0) throw Error(result.stderr.toString().trim())
}

/** Untracked node_modules fixtures: the installed @opencode manifests. */
function installNodeModules(dir: string, version: string): void {
  for (const name of [...DEV_PACKAGES, "rune-sdk"]) {
    const packageDir = join(dir, "node_modules", "@opencode", name)
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(
      join(packageDir, "package.json"),
      `${JSON.stringify({ name: `@opencode/${name}`, version })}\n`,
    )
  }
}

function repoFixture(): string {
  const dir = fixtureRepo({
    "package.json": JSON.stringify(manifestFixture(), null, 2),
    "src/app.ts": "export const ok = true\n",
    "README.md": "# LAZERS\n",
  })
  return dir
}

test("rewritePins normalizes every @opencode dev+peer pin to the exact cleared version", () => {
  const manifest = {
    name: "opencode-lazers",
    version: "0.3.5",
    devDependencies: {
      "@opencode/ai": "^2.4.2",
      "@opencode/client": "^2.4.2",
      "@opencode/plugin": "~2.4.2",
      "@opencode/schema": "2.4.2",
      "@opencode/sdk": "^2.4.2",
      "@opencode/server": "2.4.2",
      typescript: "5.9.3",
    },
    peerDependencies: {
      "@opencode/client": "^2.4.2",
      "@opencode/plugin": "^2.4.2",
      "@opencode/schema": "2.4.2",
    },
  }
  const serialized = rewritePins(manifest, "2.5.1")
  const rewritten = JSON.parse(serialized)
  for (const name of DEV_PACKAGES)
    expect(rewritten.devDependencies[`@opencode/${name}`]).toBe("2.5.1")
  for (const name of PEER_PACKAGES)
    expect(rewritten.peerDependencies[`@opencode/${name}`]).toBe("2.5.1")
  expect(rewritten.devDependencies["@opencode/rune-sdk"]).toBe("npm:@opencode/plugin@2.5.1")
  expect(rewritten.devDependencies.typescript).toBe("5.9.3")
  expect(rewritten.name).toBe("opencode-lazers")
  expect(rewritten.version).toBe("0.3.5")
  expect(serialized.endsWith("}\n")).toBe(true)
})

test("rewritePins refuses a manifest missing a required pin", () => {
  expect(() => rewritePins({ devDependencies: {} }, "2.5.1")).toThrow("@opencode/ai")
  expect(() =>
    rewritePins(
      {
        devDependencies: Object.fromEntries(
          DEV_PACKAGES.map((name) => [`@opencode/${name}`, "2.4.2"]),
        ),
        peerDependencies: {},
      },
      "2.5.1",
    ),
  ).toThrow("@opencode/client")
})

test("bumpPatchVersion increments the patch digit only", () => {
  expect(bumpPatchVersion("0.3.5")).toBe("0.3.6")
  expect(bumpPatchVersion("0.3.9")).toBe("0.3.10")
  expect(bumpPatchVersion("1.2.3")).toBe("1.2.4")
  expect(() => bumpPatchVersion("0.3")).toThrow()
  expect(() => bumpPatchVersion("latest")).toThrow()
})

test("installedOpencodeVersions reads the installed manifests including Rune and the equality guard is strict", () => {
  const dir = mkdtempSync(join(tmpdir(), "canary-bump-"))
  fixtureDirs.push(dir)
  installNodeModules(dir, "2.5.1")
  const installed = installedOpencodeVersions(dir)
  expect(Object.keys(installed).sort()).toEqual([...DEV_PACKAGES, "rune-sdk"].sort())
  expect(() => assertInstalledEqualCleared({ ...installed, "rune-sdk": "2.6.6" }, "2.5.1")).toThrow(
    "@opencode/rune-sdk@2.6.6",
  )
  expect(installed.server).toBe("2.5.1")
  expect(() => assertInstalledEqualCleared(installed, "2.5.1")).not.toThrow()
  expect(() => assertInstalledEqualCleared({ ...installed, schema: "2.4.2" }, "2.5.1")).toThrow(
    "@opencode/schema@2.4.2",
  )
})

test("nestedOpencodeCopies reports copies nested under a package and never the hoisted tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "canary-bump-"))
  fixtureDirs.push(dir)
  installNodeModules(dir, "2.5.1")
  // A clean hoisted tree: the relative start path does not match the pattern itself.
  expect(nestedOpencodeCopies(dir)).toEqual([])
  // The bun-upgrade failure mode: a duplicate copy nested under a package.
  mkdirSync(join(dir, "node_modules", "@opencode", "schema", "node_modules", "@opencode"), {
    recursive: true,
  })
  expect(nestedOpencodeCopies(dir)).toEqual([
    "node_modules/@opencode/schema/node_modules/@opencode",
  ])
})

test("latestReleaseTag finds the newest reachable v* tag and tolerates a tagless repo", () => {
  const tagged = repoFixture()
  tagRepo(tagged, "v0.3.5")
  expect(latestReleaseTag(tagged)).toBe("v0.3.5")
  const tagless = fixtureRepo({ "package.json": JSON.stringify(manifestFixture()) })
  expect(latestReleaseTag(tagless)).toBeNull()
})

test("srcChangesSince lists only src/ paths changed since the baseline", () => {
  const dir = repoFixture()
  tagRepo(dir, "v0.3.5")
  commitFiles(
    dir,
    {
      "src/app.ts": "export const ok = false\n",
      "src/newer.ts": "export const newer = true\n",
      "README.md": "# changed too\n",
      ".github/workflows/ci.yml": "name: ci\n",
    },
    "chore: mixed changes",
  )
  expect(srcChangesSince(dir, "v0.3.5")).toEqual(["src/app.ts", "src/newer.ts"])
})

test("a same-version re-pass pushes and releases nothing", () => {
  const dir = repoFixture()
  tagRepo(dir, "v0.3.5")
  installNodeModules(dir, "2.4.2")
  const plan = computeClearancePlan(dir, "2.4.2")
  expect(plan.currentPin).toBe("2.4.2")
  expect(plan.latestTag).toBe("v0.3.5")
  expect(plan.installedEqualCleared).toBe(true)
  expect(plan.newClearance).toBe(false)
  expect(plan.release).toBe(false)
  expect(plan.skipReason).toContain("already match")
  expect(plan.srcChanged).toEqual([])
})

test("a new clearance without src/ changes bumps pins but releases nothing", () => {
  const dir = repoFixture()
  tagRepo(dir, "v0.3.5")
  commitFiles(dir, { "README.md": "# docs only\n" }, "docs: touch the readme")
  installNodeModules(dir, "2.5.1")
  const plan = computeClearancePlan(dir, "2.5.1")
  expect(plan.newClearance).toBe(true)
  expect(plan.release).toBe(false)
  expect(plan.skipReason).toContain("no src/ changes")
})

test("a new clearance with a src/ diff releases the next patch version", () => {
  const dir = repoFixture()
  tagRepo(dir, "v0.3.5")
  commitFiles(dir, { "src/app.ts": "export const ok = false\n" }, "feat(app): change behaviour")
  installNodeModules(dir, "2.5.1")
  const plan = computeClearancePlan(dir, "2.5.1")
  expect(plan.newClearance).toBe(true)
  expect(plan.release).toBe(true)
  expect(plan.skipReason).toBeNull()
  expect(plan.srcChanged).toEqual(["src/app.ts"])
  expect(plan.nextVersion).toBe("0.3.6")
  expect(plan.nextTag).toBe("v0.3.6")
  expect(renderPlan(plan)).toContain("Release decision: cut v0.3.6")
})

test("without any release tag the whole src/ tree counts as changed", () => {
  const dir = fixtureRepo({
    "package.json": JSON.stringify(manifestFixture()),
    "src/app.ts": "export const ok = true\n",
  })
  installNodeModules(dir, "2.5.1")
  const plan = computeClearancePlan(dir, "2.5.1")
  expect(plan.latestTag).toBeNull()
  expect(plan.srcChanged).toEqual(["src/app.ts"])
  expect(plan.release).toBe(true)
})

test("workflow dispatch uses GitHub's returned run ID for the requested tag", () => {
  const request = workflowDispatchRequest("v0.3.6", "owner/repo")
  expect(request.args).toEqual([
    "api",
    "-H",
    "X-GitHub-Api-Version: 2026-03-10",
    "--method",
    "POST",
    "repos/owner/repo/actions/workflows/release.yml/dispatches",
    "--input",
    "-",
  ])
  expect(JSON.parse(request.input)).toEqual({
    ref: "main",
    inputs: { version: "v0.3.6", publish: true },
  })
  expect(dispatchedWorkflowRunID('{"workflow_run_id":12345}')).toBe(12345)
  expect(() => dispatchedWorkflowRunID('{"workflow_run_id":null}')).toThrow("workflow_run_id")
  expect(() => workflowDispatchRequest("v0.3.6", "owner/repo/extra")).toThrow("OWNER/REPO")
})

test("release branch and tag publish atomically and an identical retry is safe", () => {
  const dir = repoFixture()
  gitFixture(dir, "branch", "-M", "main")
  const bare = mkdtempSync(join(tmpdir(), "canary-remote-"))
  fixtureDirs.push(bare)
  gitFixture(bare, "init", "--bare")
  tagRepo(dir, "v0.3.6")
  pushReleaseRefs(dir, bare, "v0.3.6")
  pushReleaseRefs(dir, bare, "v0.3.6")
  expect(gitFixture(bare, "rev-parse", "refs/heads/main")).toBe(
    gitFixture(dir, "rev-parse", "HEAD"),
  )
  expect(gitFixture(bare, "rev-parse", "refs/tags/v0.3.6")).toBe(
    gitFixture(dir, "rev-parse", "refs/tags/v0.3.6"),
  )
})

function gitFixture(dir: string, ...args: Array<string>): string {
  const result = Bun.spawnSync(["git", "-C", dir, ...args], { stderr: "pipe" })
  if (result.exitCode !== 0) throw Error(result.stderr.toString().trim())
  return result.stdout.toString().trim()
}
