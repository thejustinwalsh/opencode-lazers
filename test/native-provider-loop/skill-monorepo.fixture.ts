import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { $ } from "bun"
import type { ScriptedProvider, CapturedRequest } from "./native-host.fixture.ts"
export const skillQuestionBatches = (provider: ScriptedProvider) =>
  provider.decisionQuestionNames.filter((batch) =>
    batch.some((name) => name.startsWith("scopeSkill")),
  )
export const workerAssignment = (request: CapturedRequest) =>
  request.prompt
    .filter((m) => m.role === "user")
    .flatMap((m) =>
      typeof m.content === "string"
        ? [m.content]
        : m.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
    )
    .join("\n")
export async function setupSkillMonorepo(root: string, config: string) {
  for (const id of ["react-web", "react-native", "backend", "receipt-contract"]) {
    const dir = join(config, "skills", id)
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, "SKILL.md"),
      `---\nname: ${id}\ndescription: General ${id} development\n---\nNative fixture skill.\n`,
    )
  }
  for (const [area, dependency] of [
    ["mobile", "react-native"],
    ["web", "react-dom"],
    ["shared", "react"],
    ["api", "express"],
  ] as const) {
    const dir = join(root, "apps", area)
    await mkdir(join(dir, "src"), { recursive: true })
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: area, dependencies: { [dependency]: "1.0.0" } }),
    )
  }
  await writeFile(
    join(root, "apps/api/src/routes.ts"),
    'import express from "express"\nexport const api=express()\n',
  )
  await $`git -C ${root} add apps`.quiet()
  await $`git -C ${root} commit -qm "test: seed mixed platform workspaces"`.quiet()
}
