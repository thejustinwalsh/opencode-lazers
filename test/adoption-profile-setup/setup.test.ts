import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkEnvironment } from "../../src/runner/checks.ts"
import {
  runProfileInstall,
  type RetainedCheckProfile,
} from "../../src/runner/retained-verification/isolation.ts"
import { runProvenProfileInstalls } from "../../src/runner/retained-verification/profile-dependency-install.ts"
import { parseProfile } from "../../src/projects/profile.ts"
import { adoptionProfileInput } from "../../src/projects/profile-runtime.ts"
import { activateRevision } from "../../src/projects/profile-store.ts"
import { registerProject, resetProjectAliasCache } from "../../src/project-key.ts"
import { TaskRepository } from "../../src/storage.ts"

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lazers-adoption-profile-"))
  mkdirSync(join(root, "website"), { recursive: true })
  mkdirSync(join(root, "packages", "nested-fixture"), { recursive: true })
  writeFileSync(
    join(root, "website", "package.json"),
    JSON.stringify({
      name: "website",
      private: true,
      dependencies: { "nested-fixture": "file:../packages/nested-fixture" },
    }),
  )
  writeFileSync(
    join(root, "packages", "nested-fixture", "package.json"),
    JSON.stringify({ name: "nested-fixture", version: "1.0.0", main: "index.js" }),
  )
  writeFileSync(
    join(root, "packages", "nested-fixture", "index.js"),
    'module.exports = "resolved"\n',
  )
  const profile: RetainedCheckProfile = {
    revisionID: 8,
    revision: 3,
    profile: {
      toolchains: ["bun"],
      verify: [],
      fix: [],
      env: [],
      audit: "fallow",
      install: "bun install --cwd website --no-save --ignore-scripts",
      source: { include: ["**"], exclude: [] },
    },
    installs: [
      { source: "profile", command: "bun install --cwd website --no-save --ignore-scripts" },
    ],
  }
  return { root, profile }
}

async function resolves(root: string) {
  const script = join(root, "website", "check.cjs")
  writeFileSync(
    script,
    'const path = require.resolve("nested-fixture"); if (!path.startsWith(process.cwd())) process.exit(2); if (require(path) !== "resolved") process.exit(3)\n',
  )
  const result = Bun.spawnSync(["bun", "run", script], {
    cwd: join(root, "website"),
    stdout: "pipe",
    stderr: "pipe",
  })
  return result.exitCode === 0
}

for (const phase of ["task", "combined"] as const) {
  test(`adoption ${phase} setup resolves a real nested local package before checks`, async () => {
    const f = fixture()
    try {
      expect(await resolves(f.root)).toBe(false)
      await runProvenProfileInstalls({
        profile: f.profile,
        candidateWorkspace: f.root,
        environment: checkEnvironment(process.env, f.profile.profile.toolchains),
        signal: new AbortController().signal,
        install: runProfileInstall,
      })
      expect(await resolves(f.root)).toBe(true)
      expect(existsSync(join(f.root, "website", "node_modules", "nested-fixture"))).toBe(true)
    } finally {
      rmSync(f.root, { recursive: true, force: true })
    }
  })
}

test("failed adoption profile setup does not run checks and a retry can resolve dependencies", async () => {
  const f = fixture()
  let checks = 0
  let installations = 0
  try {
    const check = async () => {
      checks++
      return resolves(f.root)
    }
    await expect(
      runProvenProfileInstalls({
        profile: f.profile,
        candidateWorkspace: f.root,
        environment: checkEnvironment(process.env, f.profile.profile.toolchains),
        signal: new AbortController().signal,
        install: async () => {
          installations++
          throw new Error("partial install failure")
        },
      }).then(check),
    ).rejects.toThrow("partial install failure")
    expect(checks).toBe(0)
    await runProvenProfileInstalls({
      profile: f.profile,
      candidateWorkspace: f.root,
      environment: checkEnvironment(process.env, f.profile.profile.toolchains),
      signal: new AbortController().signal,
      install: async (input) => {
        installations++
        await runProfileInstall(input)
      },
    })
    expect(await check()).toBe(true)
    expect(installations).toBe(2)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("adoption setup keeps its pinned profile revision after a newer revision activates", async () => {
  const f = fixture()
  const repository = new TaskRepository(join(f.root, "tasks.sqlite"), f.root)
  const { key } = await registerProject(repository, { directory: f.root, opencodeProjectID: "p" })
  const profileFor = (install: string) => {
    const parsed = parseProfile({
      toolchains: ["bun"],
      verify: [{ id: "check", command: "true" }],
      install,
      source: { include: ["**"], exclude: [] },
    })
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
    return parsed.profile
  }
  const activate = (install: string) =>
    activateRevision(repository, {
      projectKey: key,
      profile: profileFor(install),
      author: { kind: "owner" },
      reason: "adoption setup fixture",
      proofs: [
        {
          key: "install:0",
          command: install,
          outcome: "proven",
          exitCode: 0,
          timedOut: false,
          durationMs: 1,
          stdoutTail: "",
          stderrTail: "",
          ranAt: Date.now(),
        },
      ],
    })
  try {
    const original = activate("bun install --cwd website --no-save --ignore-scripts")
    const adoptionID = crypto.randomUUID()
    const first = adoptionProfileInput(repository, f.root, f.root, adoptionID).profile!
    expect(first.revisionID).toBe(original.id)
    activate("false")
    const resumed = adoptionProfileInput(repository, f.root, f.root, adoptionID).profile!
    expect(resumed.revisionID).toBe(original.id)
    expect(resumed.installs).toEqual(first.installs)
  } finally {
    resetProjectAliasCache()
    repository.close()
    rmSync(f.root, { recursive: true, force: true })
  }
})
