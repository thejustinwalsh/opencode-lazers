import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkEnvironment } from "../../src/runner/checks.ts"
import { fingerprint } from "../../src/identity.ts"
import {
  runProfileInstall,
  RetainedSetupProcessTreeUncertainError,
  type RetainedCheckProfile,
} from "../../src/runner/retained-verification/isolation.ts"
import { runProvenProfileInstalls } from "../../src/runner/retained-verification/profile-dependency-install.ts"
import { parseProfile } from "../../src/projects/profile.ts"
import { adoptionProfileInput } from "../../src/projects/profile-runtime.ts"
import { activateRevision } from "../../src/projects/profile-store.ts"
import { registerProject, resetProjectAliasCache } from "../../src/project-key.ts"
import { TaskRepository } from "../../src/storage.ts"
import { fixture as adoptionFixture } from "../adoption-isolated-candidate/runner-fixture.ts"
import {
  adoptionCommand,
  isolatedCandidate,
  strand,
  waitForAdoptionState,
} from "../adoption-isolated-candidate/lifecycle-support.ts"
import { git } from "../../src/runner/artifacts.ts"
import { waitForAdoptionCondition } from "../adoption-isolated-candidate/lifecycle-support.ts"
import {
  verificationActivity,
  verificationActivityKey,
} from "../../src/runner/verification-activities.ts"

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

const nestedFiles = {
  ".gitignore": "node_modules/\n",
  "website/package.json": JSON.stringify({
    name: "website",
    private: true,
    dependencies: { "nested-fixture": "file:../packages/nested-fixture" },
  }),
  "packages/nested-fixture/package.json": JSON.stringify({
    name: "nested-fixture",
    version: "1.0.0",
    main: "index.js",
  }),
  "packages/nested-fixture/index.js": 'module.exports = "resolved"\n',
  "website/check.cjs": 'if (require("nested-fixture") !== "resolved") process.exit(7)\n',
}

async function enableAdoptionInstall(f: ReturnType<typeof adoptionFixture>, install?: string) {
  const { key } = await registerProject(f.repository, {
    directory: f.root,
    opencodeProjectID: "project",
  })
  const parsed = parseProfile({
    toolchains: ["bun"],
    verify: [{ id: "nested", command: "bun run website/check.cjs" }],
    install,
    source: { include: ["**"], exclude: [] },
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
  return activateRevision(f.repository, {
    projectKey: key,
    profile: parsed.profile,
    author: { kind: "owner" },
    reason: "adoption nested dependency lifecycle test",
    proofs: [
      {
        key: "install:0",
        command: install ?? "bun install --ignore-scripts --no-save --no-progress",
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
}

test("TaskRuntime prepares both native adoption workspaces before their authored nested checks", async () => {
  const combinedCommand = "bun run website/check.cjs"
  const command = 'test "$(cat result.txt)" = good && bun run website/check.cjs'
  const f = adoptionFixture("failed-task", undefined, {
    committedFiles: nestedFiles,
    taskCommand: command,
    combinedCommand,
    combinedCheckID: "profile-setup",
  })
  try {
    const { node, attempt } = await strand(f)
    await enableAdoptionInstall(f, "bun install --cwd website --no-save --ignore-scripts")
    const { directory, commit } = await isolatedCandidate(f, node.artifact!)
    const before = {
      candidate: git(directory, ["rev-parse", "HEAD"]),
      home: git(f.root, ["rev-parse", "HEAD"]),
      attempt: git(attempt.workspace, ["rev-parse", "HEAD"]),
    }
    const adoption = (await f.runtime.command(
      { ...adoptionCommand(f, attempt.id, node.artifact!, commit), candidateWorkspace: directory },
      "owner",
    )) as { adoptionID: string }
    await waitForAdoptionState(f, adoption.adoptionID, "accepted")
    const adopted = f.store.adoption(adoption.adoptionID)!
    expect(existsSync(join(adopted.task_workspace!, "website/node_modules/nested-fixture"))).toBe(
      true,
    )
    expect(
      existsSync(join(adopted.combined_workspace!, "website/node_modules/nested-fixture")),
    ).toBe(true)
    expect(f.store.adoptionChecks(adoption.adoptionID, "task")[0]?.state).toBe("completed")
    expect(f.store.adoptionChecks(adoption.adoptionID, "combined")[0]?.state).toBe("completed")
    const combinedSetup = f.store.effects(f.planID).find((effect) => {
      return (
        effect.kind === "adoption-profile-setup" &&
        JSON.parse(effect.payload).workspace === adopted.combined_workspace
      )
    })!
    const setupReceipt = JSON.parse(
      readFileSync(JSON.parse(combinedSetup.payload).receiptPath, "utf8"),
    )
    expect(setupReceipt).toEqual(JSON.parse(combinedSetup.receipt!).check)
    expect({
      candidate: git(directory, ["rev-parse", "HEAD"]),
      home: git(f.root, ["rev-parse", "HEAD"]),
      attempt: git(attempt.workspace, ["rev-parse", "HEAD"]),
    }).toEqual(before)
  } finally {
    await f.runtime.stop()
  }
})

test("adoption continues after a task check changes ignored installed dependencies", async () => {
  const installs: string[] = []
  const f = adoptionFixture("failed-task", undefined, {
    manualTicks: true,
    committedFiles: nestedFiles,
    taskChecks: [
      {
        id: "populate-output",
        command:
          'mkdir -p website/node_modules/ignored-output && printf "module.exports = \\"ready\\"\\n" > website/node_modules/ignored-output/index.js',
      },
      {
        id: "consume-output",
        command: `cd website && bun -e 'if (require("ignored-output") !== "ready") process.exit(1)'`,
      },
    ],
    combinedCommand: `cd website && bun -e 'if (require("nested-fixture") !== "resolved") process.exit(1)'`,
    retainedDependencyInstaller: async (input) => {
      installs.push(input.candidateWorkspace)
      await runProfileInstall(input)
    },
  })
  try {
    const { node, attempt } = await strand(f)
    const candidate = await isolatedCandidate(f, node.artifact!)
    await enableAdoptionInstall(f, "bun install --cwd website --no-save --ignore-scripts")
    const adoption = (await f.runtime.command(
      {
        ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
        candidateWorkspace: candidate.directory,
      },
      "owner",
    )) as { adoptionID: string }
    await waitForAdoptionState(f, adoption.adoptionID, "accepted")
    const row = f.store.adoption(adoption.adoptionID)!
    const taskWorkspace = row.task_workspace
    if (taskWorkspace === null) throw new Error("Adoption task workspace was not persisted")
    const combinedWorkspace = row.combined_workspace
    if (combinedWorkspace === null) throw new Error("Adoption combined workspace was not persisted")
    const checks = ["task", "combined"].flatMap((phase) =>
      f.store.adoptionChecks(adoption.adoptionID, phase as "task" | "combined"),
    )
    expect(checks.map((check) => [check.check_id, JSON.parse(check.receipt!).exitCode])).toEqual([
      ["populate-output", 0],
      ["consume-output", 0],
      ["combined-check", 0],
    ])
    expect(checks.map((check) => check.workspace)).toEqual([
      taskWorkspace,
      taskWorkspace,
      combinedWorkspace,
    ])
    const setups = f.store
      .effects(f.planID)
      .filter((effect) => effect.kind === "adoption-profile-setup")
    expect(setups.map((effect) => effect.state)).toEqual(["completed", "completed"])
    expect(setups.map((effect) => JSON.parse(effect.payload).workspace)).toEqual([
      taskWorkspace,
      combinedWorkspace,
    ])
    expect(installs).toEqual([taskWorkspace, combinedWorkspace])
  } finally {
    await f.runtime.stop()
  }
})

test("a missing dependency is reported by the authored check without reinstall or setup hold", async () => {
  const installs: string[] = []
  const f = adoptionFixture("failed-task", undefined, {
    manualTicks: true,
    committedFiles: nestedFiles,
    taskChecks: [
      {
        id: "remove-dependency",
        command: "rm -rf website/node_modules/nested-fixture",
      },
      {
        id: "dependency-required",
        command: `cd website && bun -e 'require("nested-fixture")'`,
      },
    ],
    retainedDependencyInstaller: async (input) => {
      installs.push(input.candidateWorkspace)
      await runProfileInstall(input)
    },
  })
  try {
    const { node, attempt } = await strand(f)
    const candidate = await isolatedCandidate(f, node.artifact!)
    await enableAdoptionInstall(f, "bun install --cwd website --no-save --ignore-scripts")
    const adoption = (await f.runtime.command(
      {
        ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
        candidateWorkspace: candidate.directory,
      },
      "owner",
    )) as { adoptionID: string }
    await waitForAdoptionState(f, adoption.adoptionID, "held")
    const checks = f.store.adoptionChecks(adoption.adoptionID, "task")
    expect(checks.map((check) => [check.check_id, check.state])).toEqual([
      ["remove-dependency", "completed"],
      ["dependency-required", "completed"],
    ])
    expect(JSON.parse(checks[0]!.receipt!).exitCode).toBe(0)
    expect(JSON.parse(checks[1]!.receipt!)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringMatching(/Cannot find (?:module|package) 'nested-fixture'/),
    })
    expect(f.store.plan(f.planID)?.reason).toContain("Task verification command failed")
    const taskWorkspace = f.store.adoption(adoption.adoptionID)!.task_workspace
    if (taskWorkspace === null) throw new Error("Adoption task workspace was not persisted")
    expect(installs).toEqual([taskWorkspace])
    expect(
      f.store.effects(f.planID).filter((effect) => effect.kind === "adoption-profile-setup"),
    ).toHaveLength(1)
  } finally {
    await f.runtime.stop()
  }
})

test("reopen keeps the pinned profile and completed task receipt when combined setup is interrupted", async () => {
  let combinedSetupStarted = false
  const commands: { workspace: string; command: string[] }[] = []
  const f = adoptionFixture("failed-task", undefined, {
    committedFiles: nestedFiles,
    taskCommand:
      'test "$(cat result.txt)" = good && bun run website/check.cjs && rm -rf website/node_modules/nested-fixture',
    combinedCommand: "bun run website/check.cjs",
    retainedDependencyInstaller: async (input) => {
      commands.push({ workspace: input.candidateWorkspace, command: input.command ?? [] })
      if (input.candidateWorkspace.includes("-combined") && !combinedSetupStarted) {
        combinedSetupStarted = true
        await new Promise<void>((_, reject) => {
          const abort = () => reject(new Error("cancelled during combined setup"))
          if (input.signal.aborted) abort()
          else input.signal.addEventListener("abort", abort, { once: true })
        })
      }
      await runProfileInstall(input)
    },
  })
  try {
    const { node, attempt } = await strand(f)
    const originalAttempt = structuredClone(f.store.attempt(attempt.id))
    const candidate = await isolatedCandidate(f, node.artifact!)
    const homeHead = git(f.root, ["rev-parse", "HEAD"])
    const installCommand = "bun install --cwd website --no-save --ignore-scripts"
    await enableAdoptionInstall(f, installCommand)
    const adoption = (await f.runtime.command(
      {
        ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
        candidateWorkspace: candidate.directory,
      },
      "owner",
    )) as { adoptionID: string }
    await waitForAdoptionCondition(
      f,
      adoption.adoptionID,
      "combined setup started after task receipt",
      () =>
        combinedSetupStarted &&
        f.store.adoptionChecks(adoption.adoptionID, "task")[0]?.state === "completed",
    )
    const taskReceipt = f.store.adoptionChecks(adoption.adoptionID, "task")[0]?.receipt
    expect(taskReceipt).toBeTruthy()
    const taskWorkspace = f.store.adoption(adoption.adoptionID)!.task_workspace!
    const taskSetup = f.store
      .effects(f.planID)
      .findLast(
        (effect) =>
          effect.kind === "adoption-profile-setup" &&
          JSON.parse(effect.payload).workspace === taskWorkspace,
      )!
    // Older builds persisted an output witness in the successful setup receipt.
    // The task check has already removed that output, so the witness is stale.
    const previousBuildReceipt = JSON.parse(taskSetup.receipt!)
    previousBuildReceipt.setupOutputIdentity = "previous-build-output"
    previousBuildReceipt.check.stdout = previousBuildReceipt.setupOutputIdentity
    f.store.atomic((db) =>
      db
        .query("UPDATE runner_effects SET receipt=? WHERE id=?")
        .run(JSON.stringify(previousBuildReceipt), taskSetup.id),
    )
    await enableAdoptionInstall(f, "false")
    await f.reopen()
    await waitForAdoptionState(f, adoption.adoptionID, "accepted")
    expect(commands.length).toBeGreaterThanOrEqual(3)
    expect(commands.every((entry) => entry.command[2] === installCommand)).toBe(true)
    expect(
      commands.filter(
        (entry) => entry.workspace === f.store.adoption(adoption.adoptionID)?.task_workspace,
      ),
    ).toHaveLength(1)
    expect(f.store.adoption(adoption.adoptionID)?.input_fingerprint).toBeTruthy()
    expect(f.store.adoptionChecks(adoption.adoptionID, "task")[0]?.receipt).toBe(taskReceipt)
    expect(f.store.attempt(attempt.id)).toEqual(originalAttempt)
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(homeHead)
    expect(git(candidate.directory, ["rev-parse", "HEAD"])).toBe(candidate.commit)
  } finally {
    await f.runtime.stop()
  }
})

test("cancelling during owned setup waits for settlement and never starts authored checks", async () => {
  let installerStarted = false
  let installerSettled = false
  let releaseInstaller!: () => void
  const installerGate = new Promise<void>((resolve) => (releaseInstaller = resolve))
  const f = adoptionFixture("failed-task", undefined, {
    manualTicks: true,
    committedFiles: nestedFiles,
    taskCommand: 'test "$(cat result.txt)" = good && bun run website/check.cjs',
    combinedCommand: "bun run website/check.cjs",
    retainedDependencyInstaller: async (input) => {
      installerStarted = true
      await installerGate
      try {
        await runProfileInstall(input)
      } finally {
        installerSettled = true
      }
    },
  })
  try {
    const { node, attempt } = await strand(f)
    const originalAttempt = structuredClone(f.store.attempt(attempt.id))
    const candidate = await isolatedCandidate(f, node.artifact!)
    const homeHead = git(f.root, ["rev-parse", "HEAD"])
    await enableAdoptionInstall(f, "bun install --cwd website --no-save --ignore-scripts")
    const adoption = (await f.runtime.command(
      {
        ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
        candidateWorkspace: candidate.directory,
      },
      "owner",
    )) as { adoptionID: string }
    await waitForAdoptionCondition(
      f,
      adoption.adoptionID,
      "installer activity started",
      () => installerStarted,
    )
    expect(f.store.adoptionChecks(adoption.adoptionID, "task")).toHaveLength(0)
    await f.runtime.command(
      {
        action: "cancel",
        requestID: "cancel-setup",
        planID: f.planID,
        reason: "stop during setup",
      },
      "owner",
    )
    expect(f.store.adoptionChecks(adoption.adoptionID, "task")).toHaveLength(0)
    expect(installerSettled).toBe(false)
    releaseInstaller()
    await waitForAdoptionCondition(f, adoption.adoptionID, "cancelled setup settlement", () =>
      f.store
        .effects(f.planID)
        .some((effect) => effect.kind === "adoption-profile-setup" && effect.state === "failed"),
    )
    expect(installerSettled).toBe(true)
    expect(f.store.adoptionChecks(adoption.adoptionID, "task")).toHaveLength(0)
    expect(git(candidate.directory, ["rev-parse", "HEAD"])).toBe(candidate.commit)
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(homeHead)
    expect(f.store.attempt(attempt.id)).toEqual(originalAttempt)
  } finally {
    releaseInstaller()
    await f.runtime.stop()
  }
})

for (const cancelled of [false, true]) {
  test(`TaskRuntime preserves adoption workspace after ${cancelled ? "cancelled" : "failed"} uncertain setup, including reopen`, async () => {
    let installAttempts = 0
    let releaseFailure!: () => void
    const failureGate = new Promise<void>((resolve) => (releaseFailure = resolve))
    const f = adoptionFixture("failed-task", undefined, {
      manualTicks: true,
      allowUnsettledActivityShutdown: true,
      committedFiles: { ...nestedFiles, ".gitignore": "node_modules/\n/bun.lock\n" },
      taskCommand: 'test "$(cat result.txt)" = good && bun run website/check.cjs',
      combinedCommand: "bun run website/check.cjs",
      retainedDependencyInstaller: async (input) => {
        installAttempts++
        if (cancelled) {
          await new Promise<void>((_, reject) => {
            const abort = () =>
              reject(
                new RetainedSetupProcessTreeUncertainError(
                  "installer process tree could not be observed",
                ),
              )
            if (input.signal.aborted) abort()
            else input.signal.addEventListener("abort", abort, { once: true })
          })
        }
        await failureGate
        throw new RetainedSetupProcessTreeUncertainError(
          "installer process tree could not be observed",
        )
      },
    })
    try {
      const { node, attempt } = await strand(f)
      const candidate = await isolatedCandidate(f, node.artifact!)
      await enableAdoptionInstall(f)
      const adoption = (await f.runtime.command(
        {
          ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
          candidateWorkspace: candidate.directory,
        },
        "owner",
      )) as { adoptionID: string }
      await waitForAdoptionCondition(
        f,
        adoption.adoptionID,
        "uncertain installer started",
        () => installAttempts === 1,
      )
      if (cancelled) {
        await f.runtime.command(
          {
            action: "cancel",
            requestID: "cancel-uncertain-setup",
            planID: f.planID,
            reason: "stop during uncertain setup",
          },
          "owner",
        )
      } else releaseFailure()
      await waitForAdoptionCondition(f, adoption.adoptionID, "uncertain setup held", () =>
        f.store
          .effects(f.planID)
          .some(
            (effect) => effect.kind === "adoption-profile-setup" && effect.state === "uncertain",
          ),
      )
      const row = f.store.adoption(adoption.adoptionID)!
      const workspace = row.task_workspace!
      expect(existsSync(workspace)).toBe(true)
      expect(
        f.store
          .effects(f.planID)
          .filter((effect) => effect.kind === "adoption-profile-setup")
          .map((effect) => effect.state),
      ).toEqual(["uncertain"])
      const setupEffect = f.store
        .effects(f.planID)
        .find((effect) => effect.kind === "adoption-profile-setup")!
      const activityIdentity = {
        effectID: setupEffect.id,
        payload: setupEffect.payload,
      }
      expect(
        verificationActivity(
          verificationActivityKey(f.repository.path, setupEffect.id),
          fingerprint(activityIdentity),
        )?.summary,
      ).toMatchObject({
        settlementProblem: expect.stringContaining("installer process tree could not be observed"),
      })
      expect(f.store.adoptionChecks(adoption.adoptionID, "task")).toHaveLength(0)
      expect(installAttempts).toBe(1)
      // A possibly live installer can still write ignored files. This lockfile
      // changes the resolved default install argv without changing Git status.
      writeFileSync(join(workspace, "bun.lock"), "partial installer output")
      await f.runtime.tick()
      expect(installAttempts).toBe(1)
      await f.reopen()
      await waitForAdoptionCondition(f, adoption.adoptionID, "reopened uncertainty retained", () =>
        f.store
          .effects(f.planID)
          .some(
            (effect) => effect.kind === "adoption-profile-setup" && effect.state === "uncertain",
          ),
      )
      expect(existsSync(workspace)).toBe(true)
      expect(f.store.adoptionChecks(adoption.adoptionID, "task")).toHaveLength(0)
      await f.runtime.tick()
      expect(installAttempts).toBe(1)
    } finally {
      releaseFailure()
    }
  })
}

test("cancelled cleanup preserves unsettled combined setup even without authored checks", async () => {
  let combinedSetupStarted = false
  const f = adoptionFixture("failed-task", undefined, {
    manualTicks: true,
    skipCombinedCheck: true,
    allowUnsettledActivityShutdown: true,
    retainedDependencyInstaller: async ({ candidateWorkspace, signal }) => {
      if (!candidateWorkspace.endsWith("-combined")) return
      combinedSetupStarted = true
      await new Promise<void>((_, reject) => {
        const abort = () => reject(new RetainedSetupProcessTreeUncertainError("unobserved setup"))
        if (signal.aborted) abort()
        else signal.addEventListener("abort", abort, { once: true })
      })
    },
  })
  const { node, attempt } = await strand(f)
  const candidate = await isolatedCandidate(f, node.artifact!)
  await enableAdoptionInstall(f, "true")
  const { adoptionID } = (await f.runtime.command(
    {
      ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
      candidateWorkspace: candidate.directory,
    },
    "owner",
  )) as { adoptionID: string }
  await waitForAdoptionCondition(
    f,
    adoptionID,
    "combined setup started",
    () => combinedSetupStarted,
  )
  const row = f.store.adoption(adoptionID)!
  const workspace = row.combined_workspace!
  // Make the clean phase checkout eligible for removal except for its installer.
  git(f.root, ["merge", "--ff-only", row.combined_artifact!])
  await f.runtime.command(
    {
      action: "cancel",
      requestID: "cancel-combined-setup",
      planID: f.planID,
      reason: "stop setup",
    },
    "owner",
  )
  await waitForAdoptionState(f, adoptionID, "cancelled")
  expect(f.store.adoptionChecks(adoptionID, "combined")).toHaveLength(0)
  expect(
    f.store
      .effects(f.planID)
      .find(
        (effect) =>
          effect.kind === "adoption-profile-setup" &&
          JSON.parse(effect.payload).workspace === workspace,
      ),
  ).toMatchObject({ state: "uncertain" })
  expect(f.events).not.toContain(`remove:${workspace}`)
  expect(existsSync(workspace)).toBe(true)
})

test("an explicit adoption retry preserves the failed setup receipt", async () => {
  let installAttempts = 0
  let releaseRetry!: () => void
  const retryGate = new Promise<void>((resolve) => (releaseRetry = resolve))
  const f = adoptionFixture("failed-task", undefined, {
    committedFiles: nestedFiles,
    taskCommand: 'test "$(cat result.txt)" = good && bun run website/check.cjs',
    combinedCommand: "bun run website/check.cjs",
    retainedDependencyInstaller: async (input) => {
      if (installAttempts++ === 0) {
        mkdirSync(join(input.candidateWorkspace, "website/node_modules/nested-fixture"), {
          recursive: true,
        })
        writeFileSync(
          join(input.candidateWorkspace, "website/node_modules/nested-fixture/index.js"),
          "partial",
        )
        throw new Error("partial dependency install")
      }
      if (installAttempts === 2) await retryGate
      await runProfileInstall(input)
    },
  })
  try {
    const { node, attempt } = await strand(f)
    const originalAttempt = structuredClone(f.store.attempt(attempt.id))
    const candidate = await isolatedCandidate(f, node.artifact!)
    const homeHead = git(f.root, ["rev-parse", "HEAD"])
    await enableAdoptionInstall(f, "bun install --cwd website --no-save --ignore-scripts")
    const input = {
      ...adoptionCommand(f, attempt.id, node.artifact!, candidate.commit),
      candidateWorkspace: candidate.directory,
    }
    const command = (await f.runtime.command(input, "owner")) as { adoptionID: string }
    await waitForAdoptionCondition(
      f,
      command.adoptionID,
      "settled failure",
      () =>
        f.store.adoption(command.adoptionID)?.state === "held" &&
        f.store
          .effects(f.planID)
          .some((effect) => effect.kind === "adoption-profile-setup" && effect.state === "failed"),
    )
    const failed = f.store
      .effects(f.planID)
      .find((effect) => effect.kind === "adoption-profile-setup" && effect.state === "failed")
    expect(failed?.receipt).toContain("partial dependency install")
    expect(f.store.adoptionChecks(command.adoptionID, "task")).toHaveLength(0)
    await f.runtime.tick()
    expect(installAttempts).toBe(1)
    const retry = (await f.runtime.command(
      { ...input, requestID: "retry-after-partial-install" },
      "owner",
    )) as { adoptionID: string }
    expect(retry.adoptionID).not.toBe(command.adoptionID)
    releaseRetry()
    await waitForAdoptionState(f, retry.adoptionID, "accepted")
    expect(f.store.effects(f.planID).find((effect) => effect.id === failed?.id)).toEqual(failed)
    expect(
      f.store
        .effects(f.planID)
        .filter((effect) => effect.kind === "adoption-profile-setup")
        .map((effect) => effect.state),
    ).toEqual(["failed", "completed", "completed"])
    expect(installAttempts).toBe(3)
    expect(f.store.attempt(attempt.id)).toEqual(originalAttempt)
    expect(git(f.root, ["rev-parse", "HEAD"])).toBe(homeHead)
    expect(git(candidate.directory, ["rev-parse", "HEAD"])).toBe(candidate.commit)
  } finally {
    releaseRetry()
    await f.runtime.stop()
  }
})
