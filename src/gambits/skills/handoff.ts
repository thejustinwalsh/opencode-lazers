import type { ScopeModel } from "../../runner/scope.ts"
import type { TaskProposal } from "../../task.ts"
import { mappedSkills, type SkillMap } from "./project-map.ts"
import { scopeAreas } from "./evidence.ts"
import { platformSkills, type SkillMetadata } from "./platforms.ts"
import { suggestSkills, type SkillJudge } from "./selection.ts"

export async function prepareSkillHandoff(input: {
  root: string
  skillMap?: SkillMap | null
  scope: ScopeModel
  proposal: TaskProposal
  catalog: (signal: AbortSignal) => Promise<readonly SkillMetadata[]>
  read: (path: string, bytes: number, signal: AbortSignal) => Promise<string | undefined>
  hints: (workspace: string) => string[]
  judge: SkillJudge
}) {
  const signal = AbortSignal.timeout(8_000)
  const catalog = await input.catalog(signal)
  const authored = input.proposal.requirements.skills
  if (input.skillMap)
    return formatSuggestions(
      await mappedSkills(input.root, input.scope, input.skillMap.rules, catalog, authored, signal),
    )
  const skills = platformSkills(catalog, authored)
  if (!skills.length) return ""
  const areas = await scopeAreas({
    ...input,
    signal,
    read: (path, bytes) => input.read(path, bytes, signal),
  })
  const suggestions = await suggestSkills(skills, areas, input.proposal, input.judge, signal)
  return formatSuggestions(suggestions)
}

function formatSuggestions(suggestions: { id: string; path: string; evidence: string }[]) {
  if (!suggestions.length) return ""
  return (
    "\n\nSuggested installed skills (optional):\n" +
    suggestions
      .map(({ id, path, evidence }) => `- ${id} for ${JSON.stringify(path)} (${evidence})`)
      .join("\n")
  )
}
