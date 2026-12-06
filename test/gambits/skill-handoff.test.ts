import { afterEach, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { validProposal } from "../proposal.ts"
import { prepareSkillHandoff } from "../../src/gambits/skills/handoff.ts"
import { type SkillJudge } from "../../src/gambits/skills/selection.ts"
import { scanPackageUsage } from "../../src/gambits/inventory.ts"
import { GambitStore } from "../../src/gambits/store.ts"
import { TaskRepository } from "../../src/storage.ts"
import type { ScopeModel } from "../../src/runner/scope.ts"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function monorepo() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lz-skill-map-")))
  roots.push(root)
  const put = async (path: string, text: string) => {
    const target = join(root, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, text)
  }
  await put("package.json", JSON.stringify({ name: "root", workspaces: ["packages/*"] }))
  for (const [area, dependency] of [
    ["mobile", "react-native"],
    ["web", "react-dom"],
    ["api", "hono"],
    ["shared", "react"],
  ] as const) {
    await put(
      "packages/" + area + "/package.json",
      JSON.stringify({ name: area, dependencies: { [dependency]: "1.0.0" } }),
    )
    await put("packages/" + area + "/view.tsx", `import { render } from "${dependency}"`)
  }
  const skills = ["react-web", "react-native", "backend"].map((id) => ({
    id,
    name: id,
    description: "General " + id,
  }))
  const read = (path: string) =>
    Bun.file(join(root, path))
      .text()
      .catch(() => undefined)
  const proposal = validProposal()
  const deliver = (
    scope: ScopeModel,
    judge: SkillJudge,
    hints: (member: string) => string[] = () => [],
  ) =>
    prepareSkillHandoff({ root, scope, proposal, read, hints, catalog: async () => skills, judge })
  return { root, put, read, proposal, deliver }
}
const emptyScope: ScopeModel = { edit: [], create: [], protected: [] }

test("clear scopes use installed skills across members and update when the scoped inputs change", async () => {
  const { deliver, put, proposal } = await monorepo()
  let calls = 0
  const judge: SkillJudge = async () => {
    calls++
    return []
  }
  const scope = {
    ...emptyScope,
    edit: ["packages/api/**/*.tsx", "packages/web/view.tsx"],
    create: [{ path: "packages/mobile/new/view.tsx", purpose: "new view" }],
  }
  const packet = await deliver(scope, judge)
  expect(packet).toContain('backend for "packages/api/view.tsx"')
  expect(packet).toContain('react-web for "packages/web/view.tsx"')
  expect(packet).toContain('react-native for "packages/mobile/new/view.tsx"')
  proposal.requirements.skills = ["backend — handle HTTP routing"]
  await put("packages/mobile/package.json", JSON.stringify({ dependencies: { "react-dom": "1" } }))
  expect(await deliver({ ...scope, protected: ["packages/web/**"] }, judge)).toBe(
    '\n\nSuggested installed skills (optional):\n- react-web for "packages/mobile/new/view.tsx" (package or scoped imports: react-web)',
  )
  expect(calls).toBe(0)
})

test("ambiguous shared React paths offer only installed candidates and keep clear suggestions when Jev is unavailable", async () => {
  const { deliver } = await monorepo()
  const scope = { ...emptyScope, edit: ["packages/shared/view.tsx", "packages/api/view.tsx"] }
  let calls = 0
  const packet = await deliver(scope, async (_, options) => {
    calls++
    expect(options.map((c) => c.id)).toEqual(["react-native", "react-web"])
    return ["react-web", "invented-skill"]
  })
  expect(calls).toBe(1)
  expect(packet).toContain('react-web for "packages/shared/view.tsx"')
  expect(packet).toContain('backend for "packages/api/view.tsx"')
  expect(packet).not.toMatch(/invented|react-native/)
  expect(
    await deliver(scope, async () => {
      throw Error("timeout")
    }),
  ).toBe(
    '\n\nSuggested installed skills (optional):\n- backend for "packages/api/view.tsx" (scoped imports: backend)',
  )
})

test("Gambit initialization saves member-local import hints and dispatch rechecks them on disk", async () => {
  const { root, deliver, put, read } = await monorepo()
  const repository = new TaskRepository(join(root, "test.sqlite"), root)
  try {
    const store = new GambitStore(repository)
    const refresh = async () =>
      store.saveInventory(
        "demo",
        await scanPackageUsage({
          root,
          source: { include: ["packages/**/*.tsx"], exclude: [] },
          read: async (path) => {
            const content = await read(path)
            return content === undefined
              ? undefined
              : { content, hash: Bun.hash(content).toString() }
          },
        }),
      )
    await refresh()
    const hints = (member: string) => store.skillHints(root, member)
    expect(hints("packages/mobile")).toEqual(["packages/mobile/view.tsx"])
    await put("packages/mobile/package.json", '{"name":"mobile"}')
    const scope = {
      ...emptyScope,
      create: [{ path: "packages/mobile/new.tsx", purpose: "new implementation" }],
    }
    const noJudge: SkillJudge = async () => []
    expect(await deliver(scope, noJudge, hints)).toContain("react-native for")
    await put("packages/mobile/view.tsx", 'import { hydrateRoot } from "react-dom/client"')
    expect(await deliver(scope, noJudge, hints)).toContain("react-web for")
    await put("packages/mobile/view.tsx", "export const value=1")
    await refresh()
    expect(hints("packages/mobile")).toEqual([])
    expect(await deliver(scope, noJudge, hints)).toBe("")
  } finally {
    repository.close()
  }
})

test("an empty or disabled catalog skips source access and inference", async () => {
  const { root, proposal } = await monorepo()
  proposal.requirements.skills = ["backend — already requested"]
  let reads = 0
  let judgments = 0
  const text = await prepareSkillHandoff({
    root,
    proposal,
    scope: { ...emptyScope, edit: ["packages/api/view.tsx"] },
    catalog: async () => [
      { id: "backend", name: "Backend" },
      { id: "react-web", name: "React Web", autoinvoke: false },
    ],
    hints: () => [],
    read: async () => {
      reads++
      return undefined
    },
    judge: async () => {
      judgments++
      return []
    },
  })
  expect({ text, reads, judgments }).toEqual({ text: "", reads: 0, judgments: 0 })
})

test("a large scoped glob resolves the owning member without sampling the first files", async () => {
  const { deliver, put } = await monorepo()
  await Promise.all(
    Array.from({ length: 45 }, (_, i) =>
      put("packages/mobile/src/" + i + ".tsx", "export const value=1"),
    ),
  )
  let judgments = 0
  const text = await deliver(
    {
      ...emptyScope,
      edit: ["packages/**/*.tsx"],
      protected: ["packages/shared/**", "packages/web/**"],
    },
    async () => {
      judgments++
      return []
    },
  )
  expect(text).toContain('react-native for "packages/mobile/"')
  expect(text).toContain('backend for "packages/api/"')
  expect(text).not.toContain("react-web")
  expect(judgments).toBe(0)
})

test("reviewed custom rules survive reopening and filter by the current worker catalog and effective scope", async () => {
  const { root, proposal } = await monorepo()
  const db = join(root, "tasks.sqlite")
  const initial = new TaskRepository(db, root)
  new GambitStore(initial).saveSkillMap(0, [
    { path: "packages/shared/", skillID: "custom-layout", reason: "Shared layout contract" },
  ])
  initial.close()
  const reopened = new TaskRepository(db, root)
  try {
    const skillMap = new GambitStore(reopened).skillMap()
    expect(skillMap?.revision).toBe(1)
    const deliver = (scope: ScopeModel, enabled = true) =>
      prepareSkillHandoff({
        root,
        proposal,
        scope,
        skillMap,
        catalog: async () => [
          { id: "custom-layout", name: "Custom layout", autoinvoke: enabled },
          { id: "react-web", name: "React Web" },
        ],
        read: async () => {
          throw Error("unexpected source read")
        },
        hints: () => {
          throw Error("unexpected hint lookup")
        },
        judge: async () => {
          throw Error("unexpected Jev lookup")
        },
      })
    const create = {
      ...emptyScope,
      create: [{ path: "packages/shared/new/**/*.wgsl", purpose: "New shader" }],
      protected: ["packages/web/**"],
    }
    expect(await deliver(create)).toContain('custom-layout for "packages/shared/new/"')
    expect(await deliver(create, false)).toBe("")
    expect(await deliver({ ...create, protected: ["packages/shared/**"] })).toBe("")
    expect(await deliver({ ...emptyScope, edit: ["packages/web/view.tsx"] })).toBe("")
    proposal.requirements.skills = ["custom-layout — already requested"]
    expect(await deliver(create)).toBe("")
  } finally {
    reopened.close()
  }
})
