import type { ConfiguredDecisions } from "../../planning/decision/configured.ts"
import type { TaskProposal } from "../../task.ts"
import { systemOneClient } from "../../planning/decision/system-one.ts"
import { type Area } from "./evidence.ts"
import { platformSkills } from "./platforms.ts"

type Candidate = { id: string; description: string; areas: Pick<Area, "path" | "evidence">[] }
export type SkillJudge = (
  proposal: TaskProposal,
  candidates: Candidate[],
  signal: AbortSignal,
) => Promise<string[]>

export function configuredSkillJudge(decisions: ConfiguredDecisions): SkillJudge {
  return async (proposal, candidates, signal) => {
    const model = decisions.select()
    if (!model) return []
    const questions = Object.fromEntries(
      candidates.map((candidate, i) => [
        "scopeSkill" + i,
        {
          type: "noul" as const,
          instructions: `Does implementing the task's observable behavior require the expertise described by the installed skill "${candidate.id}"?`,
          criteria: {
            true: "A requested feature, platform API, or acceptance check directly uses the skill's expertise.",
            false:
              "Only the filename or possible consuming platform matches; the task itself is platform-neutral or concerns another technology.",
          },
        },
      ]),
    )
    const result = await systemOneClient(decisions.transport(model)).systemOne(
      {
        state: {
          objective: proposal.objective,
          acceptance: proposal.acceptance.map((a) => a.assertion),
          candidates: Object.fromEntries(candidates.map((c, i) => ["scopeSkill" + i, c])),
        },
        questions,
      },
      { signal },
    )
    return candidates
      .filter((_, i) => result.answers["scopeSkill" + i]!.noul >= 0.85)
      .map((s) => s.id)
  }
}

export async function suggestSkills(
  skills: ReturnType<typeof platformSkills>,
  areas: Area[],
  proposal: TaskProposal,
  judge: SkillJudge,
  signal: AbortSignal,
) {
  const certain = new Map<string, Pick<Area, "path" | "evidence">>()
  const choices = new Map<string, Candidate>()
  for (const area of areas) {
    const matching = skills.filter((s) => s.applies.some((p) => area.platforms.includes(p)))
    const defaults = matching.filter((s) => s.generic)
    if (!area.ambiguous && defaults.length === 1) {
      certain.set(defaults[0]!.id, area)
      continue
    }
    for (const skill of matching) {
      const entry = choices.get(skill.id) ?? {
        id: skill.id,
        description: skill.description,
        areas: [],
      }
      entry.areas.push({ path: area.path, evidence: area.evidence })
      choices.set(skill.id, entry)
    }
  }
  const candidates = [...choices.values()].filter((c) => !certain.has(c.id))
  if (candidates.length && candidates.length <= 8) {
    const picked = await judge(proposal, candidates, signal).catch((): string[] => [])
    for (const c of candidates) if (picked.includes(c.id)) certain.set(c.id, c.areas[0]!)
  }
  return [...certain].map(([id, area]) => ({ id, path: area.path, evidence: area.evidence }))
}
