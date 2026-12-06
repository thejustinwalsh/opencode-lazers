import { afterEach, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Effect } from "effect"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { z } from "zod"
import { deriveSourceDefinition } from "../context/repo-map.ts"
import { guidanceLedger, runbook } from "../guidance/index.ts"
import { registerProject, resetProjectAliasCache } from "../project-key.ts"
import { RunnerStore } from "../runner/store.ts"
import { TaskRepository } from "../storage.ts"
import { fakeTools } from "../../test/fixtures/profile/toolchain.ts"
import { registerProfileTools } from "./profile-tools.ts"
import { activeProfile, profileRevisions } from "./profile-store.ts"
import type { HostCapabilities } from "./host-capability.ts"

type Registered = Parameters<ToolEditor["add"]>[0]
const cleanups: (() => void)[] = []
const savedPath = process.env.PATH
afterEach(() => {
  process.env.PATH = savedPath
  delete process.env.MARKER
  resetProjectAliasCache()
  guidanceLedger.clear()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function setup(
  options: {
    register?: boolean
    hostCapabilities?: (directory: string, remote?: string) => Promise<HostCapabilities>
  } = {},
) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "lazers-profile-tools-")))
  const root = join(parent, "project")
  mkdirSync(join(root, "src"), { recursive: true })
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", root, ...args])
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", "git@h.com:a/t.git")
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1\n")
  git("add", "-A")
  git("-c", "user.name=f", "-c", "user.email=f@e.invalid", "commit", "-q", "-m", "base")
  const repository = new TaskRepository(join(parent, "db.sqlite"), root)
  new RunnerStore(repository)
  cleanups.push(() => {
    repository.close()
    rmSync(parent, { recursive: true, force: true })
    rmSync(`${root}.worktrees`, { recursive: true, force: true })
  })
  if (options.register !== false)
    await registerProject(repository, { directory: root, opencodeProjectID: "p" })
  const tools = new Map<string, Registered>()
  const actions: string[] = []
  const ctx = {
    location: { directory: root },
    skill: {
      list: () =>
        Effect.succeed({
          data: [
            {
              id: "receipt-contract",
              name: "Receipt contract",
              description: "Receipt layout",
              body: "private body",
            },
            { id: "manual", name: "Manual", autoinvoke: false },
          ],
        }),
    },
    tool: {
      transform: (run: (editor: ToolEditor) => void) =>
        Effect.sync(() => run({ add: (tool: Registered) => tools.set(tool.name, tool) } as never)),
    },
    permission: {
      assert: (input: { action: string }) => {
        actions.push(input.action)
        return Effect.void
      },
    },
  } as unknown as Plugin.Context
  await Effect.runPromise(
    Effect.scoped(
      registerProfileTools(ctx, repository, {
        dataDirectory: join(parent, "data"),
        ...(options.hostCapabilities ? { hostCapabilities: options.hostCapabilities } : {}),
        workspace: {
          async create({ base, name }) {
            const target = join(`${root}.worktrees`, name)
            mkdirSync(`${root}.worktrees`, { recursive: true })
            git("worktree", "add", "--detach", target, base)
            return target
          },
          async remove(target) {
            git("worktree", "remove", "--force", target)
          },
        },
      }),
    ),
  )
  const tool = tools.get("lz-project-profile")!
  const invoke = async (input: unknown, sessionID = "ses_a", cancel?: Effect.Effect<void>) => {
    const parsed = (tool.input as z.ZodType).parse(input)
    const result = await Effect.runPromise(
      tool.execute(parsed, {
        sessionID,
        agent: "architect",
        messageID: "m",
        id: "c",
        progress: () => Effect.void,
        cancel,
      } as never),
    )
    return result.output as Record<string, any>
  }
  return { repository, root, parent, tool, invoke, actions }
}

test("setup learns eligible installed skills by checkout and preserves a concurrent refresh", async () => {
  const { invoke } = await setup()
  const read = { mode: "skill-map" }
  const first = await invoke(read)
  expect(first).toMatchObject({
    revision: 0,
    rules: [],
    catalog: [{ id: "receipt-contract", name: "Receipt contract", description: "Receipt layout" }],
  })
  expect(first.catalog[0]).not.toHaveProperty("body")
  const rules = [{ path: "src/", skillID: "receipt-contract", reason: "Owns receipt layout." }]
  const save = { ...read, expectedRevision: 0, skillRules: rules }
  expect(await invoke(save)).toMatchObject({ revision: 1, rules })
  expect(await invoke({ ...save, skillRules: [] })).toMatchObject({ refused: "REVISION_CHANGED" })
  for (const change of [{ skillID: "manual" }, { path: "missing/" }]) {
    expect(
      await invoke({ ...save, expectedRevision: 1, skillRules: [{ ...rules[0], ...change }] }),
    ).toMatchObject({ refused: "INVALID_SKILL_RULE" })
  }
  expect(await invoke(read)).toMatchObject({ revision: 1, rules })
  expect(await invoke({ ...save, expectedRevision: 1, skillRules: [] })).toMatchObject({
    revision: 2,
    rules: [],
  })
})

const good = {
  verify: [{ id: "tests", command: "cargo test" }],
  toolchains: ["cargo"],
  source: { include: ["src/**/*.ts"] },
}

test("setup saves repository approval and CI retry rules independently of verification commands", async () => {
  const f = await setup()
  const repositoryReview = { requiredHumanApprovals: 2, retryTestJobs: ["unit tests"] }
  expect(await f.invoke({ mode: "repository-review", repositoryReview })).toEqual({
    repositoryReview,
  })
  expect((await f.invoke({ mode: "show" })).repositoryReview).toEqual(repositoryReview)
})

test("a second session can inspect running setup output and Stop settles the proof without saving", async () => {
  const f = await setup()
  const stop = Promise.withResolvers<void>()
  const running = f.invoke(
    {
      mode: "set",
      profile: {
        ...good,
        toolchains: [],
        install: "printf 'install waiting token=example-secret\\n' >&2; sleep 60",
      },
    },
    "ses_a",
    Effect.promise(() => stop.promise),
  )
  const outcome = running.catch((error: unknown) => error)
  try {
    const deadline = Date.now() + 5000
    let visible: unknown
    while (Date.now() < deadline) {
      const status = await f.invoke({ mode: "show" }, "ses_b")
      visible = status.runningProofs
      if (status.runningProofs?.[0]?.lastOutput) break
      await Bun.sleep(20)
    }
    expect(visible).toMatchObject([
      { sessionID: "ses_a", phase: "install:0", lastOutput: "install waiting token=[REDACTED]" },
    ])
  } finally {
    stop.resolve()
    expect(String(await outcome)).toContain("Profile setup stopped")
  }
  const show = await f.invoke({ mode: "show" }, "ses_b")
  expect(show.runningProofs).toEqual([])
  expect(show.active).toBeUndefined()
  expect(
    Bun.spawnSync(["git", "worktree", "list", "--porcelain"], { cwd: f.root }).stdout.toString(),
  ).not.toContain("profile-proof-")
})

test("show on a fresh project lists the derived source and the hardened installs", async () => {
  const f = await setup()
  const out = await f.invoke({})
  expect(out.active).toBeUndefined()
  expect(out.derivedSource).toEqual(await deriveSourceDefinition(f.root))
  expect(out.hardenedInstalls.bun).toBe("bun install --ignore-scripts --no-save --no-progress")
  expect(out.hardenedInstalls.cargo).toBe("cargo fetch --locked")
  expect(out.fallowConfig).toEqual({ repositoryFile: false, stored: false })
  expect(f.actions).toContain("lz-project-profile")
})

test("doctor uses the selected remote and returns host capabilities through the public tool", async () => {
  const calls: Array<{ directory: string; remote?: string }> = []
  const doctor: HostCapabilities = {
    remote: "upstream",
    remotePush: "github.com/owner/repo",
    repository: "github.com/owner/repo",
    git: { status: "ready", detail: "git", checked: true },
    gh: { status: "ready", detail: "gh", checked: true },
    authentication: { status: "ready", detail: "authenticated", checked: true },
    repositoryRead: { status: "ready", detail: "readable", checked: true },
    repositoryWrite: { status: "ready", detail: "writable", checked: true },
    stack: { status: "ready", detail: "gh stack", checked: true },
    localOnly: false,
    retryable: false,
  }
  const f = await setup({
    hostCapabilities: async (directory, remote) => {
      calls.push({ directory, remote })
      return doctor
    },
  })
  const result = await f.invoke({ mode: "doctor", remote: "upstream" })
  expect(result.host.remote).toBe("upstream")
  expect(result.host.repositoryRead.status).toBe("ready")
  expect(calls[0]?.remote).toBe("upstream")
})

test("an unregistered project is refused", async () => {
  const f = await setup({ register: false })
  expect(await f.invoke({})).toEqual({ refused: "PROJECT_NOT_REGISTERED" })
})

test("set with an invalid profile is refused with its issues and stores nothing", async () => {
  const f = await setup()
  const out = await f.invoke({ mode: "set", profile: { ...good, verify: [] }, reason: "x" })
  expect(out.refused).toBe("PROFILE_INVALID")
  expect(out.issues[0].code).toBe("VERIFY_EMPTY")
  const key = (await f.invoke({})).projectKey
  expect(profileRevisions(f.repository, key)).toEqual([])
})

test("a tool call makes the profile active and readable at once, and a failing command is recorded as failing", async () => {
  const f = await setup()
  const marker = join(f.parent, "marker")
  const tools = fakeTools({
    cargo:
      '#!/bin/sh\ncase "$1" in --version) echo cargo 9;; fetch) ;; test) echo ran > "$MARKER"; exit 3;; esac\n',
  })
  cleanups.push(tools.cleanup)
  process.env.MARKER = marker
  process.env.PATH = `${tools.bin}:${process.env.PATH}`
  expect(activeProfile(f.repository, f.root)).toBeUndefined()
  const first = await f.invoke({ mode: "set", profile: good, reason: "first" })
  expect(first).toMatchObject({ revision: 1, state: "active" })
  // Read straight away, with no step in between.
  expect(activeProfile(f.repository, f.root)).toMatchObject({ revision: 1 })
  const proof = first.proofs.find((p: { key: string }) => p.key === "verify:tests")
  expect(proof).toMatchObject({ outcome: "failed", exitCode: 3, command: "cargo test" })
  expect(existsSync(marker)).toBe(true)
  expect(readFileSync(marker, "utf8").trim()).toBe("ran")
  expect(first.next).toContain("active now")
  expect(JSON.stringify(first)).not.toMatch(/propos|pending|not active|confirm/i)
  expect(first.guidance).toBe(runbook("project-setup"))
  // The old mode name still works, and the next revision supersedes this one.
  const second = await f.invoke({ mode: "propose", profile: good, reason: "again" })
  expect(second.revision).toBe(2)
  expect(second.guidance).toContain("guidance was delivered earlier")
  const key = (await f.invoke({})).projectKey
  expect(
    Object.fromEntries(profileRevisions(f.repository, key).map((r) => [r.revision, r.state])),
  ).toEqual({ 1: "superseded", 2: "active" })
  expect(activeProfile(f.repository, f.root)?.revision).toBe(2)
})

test("show returns the active profile", async () => {
  const f = await setup()
  await f.invoke({ mode: "set", profile: { ...good, toolchains: [] }, reason: "x" })
  const shown = await f.invoke({})
  expect(shown.active).toMatchObject({ revision: 1, state: "active" })
  expect(shown).not.toHaveProperty("pending")
})

test("no mode confirms a profile; there is nothing to confirm", async () => {
  const f = await setup()
  expect(() => (f.tool.input as z.ZodType).parse({ mode: "confirm" })).toThrow()
})

test("guide returns the runbook", async () => {
  const f = await setup()
  expect((await f.invoke({ mode: "guide" })).guidance).toBe(runbook("project-setup"))
})

test("project setup seeds only unset role instructions without re-running profile proofs", async () => {
  const f = await setup()
  const input = {
    mode: "agent-instructions",
    agentInstructions: {
      verifier: "Open the existing Desktop app. Use the demo project; observe the requested panel.",
      architect: "Select the demo target for visual checks.",
    },
  }
  const first = await f.invoke(input)
  expect(first.agentInstructions).toEqual({ verifier: "saved", architect: "saved" })
  const second = await f.invoke({
    ...input,
    agentInstructions: { verifier: "Replace the existing instructions." },
  })
  expect(second.agentInstructions).toEqual({ verifier: "kept-existing" })
  const show = await f.invoke({ mode: "show" })
  expect(show.agentInstructionRevisions).toMatchObject({
    verifier: 1,
    architect: 1,
    auditor: 0,
  })
  expect(show.active).toBeUndefined()
})
