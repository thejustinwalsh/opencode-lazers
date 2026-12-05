import { Agent } from "@opencode/schema/agent"
import type { Agent as AgentSchema } from "@opencode/schema/agent"
import type { AgentEditor } from "@opencode/plugin/effect/agent"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { isDeepStrictEqual } from "node:util"
import type { AgentRouteReader } from "../../models/agent-route-apply.ts"
import { applyAgentRoute } from "../../models/agent-route-apply.ts"
import { isWorkerAgent } from "../worker-agent.ts"

export type NativeWorkerAgentDefinition = AgentSchema.Info

function agentID(agent: AgentSchema.Info) {
  return String(agent.id)
}

/** A worker may run as a subagent, or as either role in `all` mode; primary-only agents cannot. */
export function nativeWorkerEligibility(
  agent: AgentSchema.Info,
  selectedID: string,
): string | null {
  if (agentID(agent) !== selectedID)
    return `Native agent discovery returned ${agentID(agent)} for selected agent ${selectedID}.`
  // A task-bound Architect is a runtime-managed turn, not an OpenCode child. The built-in
  // Architect is intentionally primary-only for ordinary conversations, but the dispatcher
  // creates its task session directly and pins it to the task. Keep this exception exact: a
  // project's arbitrary primary agent must never become a worker merely by being selected.
  if (selectedID === "architect") return null
  if (agent.mode !== "subagent" && agent.mode !== "all")
    return `Native agent "${selectedID}" is primary-only; select an agent with mode "subagent" or "all".`
  return null
}

/**
 * Read canonical native definitions, not the commit-based worker checkout. Agent.list is the
 * registry authority: disabled and missing definitions are absent, while failures remain errors.
 */
export async function canonicalNativeAgents(
  ctx: Pick<Plugin.Context, "agent">,
  canonicalDirectory: string,
): Promise<readonly AgentSchema.Info[]> {
  const result = await Effect.runPromise(
    ctx.agent.list({ location: { directory: canonicalDirectory } }),
  )
  return result.data
}

export async function requireCanonicalWorkerAgent(
  ctx: Pick<Plugin.Context, "agent">,
  selectedID: string,
  canonicalDirectory: string,
): Promise<AgentSchema.Info> {
  const agents = await canonicalNativeAgents(ctx, canonicalDirectory)
  const definition = agents.find((agent) => agentID(agent) === selectedID)
  if (!definition)
    throw new Error(
      `Native worker agent "${selectedID}" is missing or disabled in the canonical project; define or enable it before scheduling.`,
    )
  const refusal = nativeWorkerEligibility(definition, selectedID)
  if (refusal) throw new Error(refusal)
  return definition
}

/** Native permission evaluation is last-match. Earlier copies of an identical rule are inert. */
function effectiveRules(rules: AgentSchema.Info["permissions"]) {
  const seen = new Set<string>()
  return rules
    .toReversed()
    .filter((rule) => {
      const key = JSON.stringify([rule.action, rule.resource, rule.effect])
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .reverse()
}

/** Compare effective registry fields. The admitted session owns its model separately. */
export function workerDefinitionMismatches(
  canonical: AgentSchema.Info,
  local: AgentSchema.Info | undefined,
): string[] {
  return local
    ? (["mode", "system", "instructions", "steps", "request", "permissions"] as const).filter(
        (key) =>
          key === "permissions"
            ? !isDeepStrictEqual(
                effectiveRules(canonical.permissions),
                effectiveRules(local.permissions),
              )
            : !isDeepStrictEqual(canonical[key], local[key]),
      )
    : ["definition missing or disabled"]
}

function replaceDefinition(target: AgentSchema.Info, source: AgentSchema.Info) {
  // AgentEditor.update creates a default entry when the worktree has no local definition. Remove
  // optional values missing from the canonical definition so a committed/stale worktree copy
  // cannot leak settings the canonical agent no longer has.
  const mutableTarget = target as unknown as Record<string, unknown>
  const canonical = source as unknown as Record<string, unknown>
  for (const key of ["model", "system", "instructions", "description", "color", "steps"])
    if (!(key in canonical)) delete mutableTarget[key]
  Object.assign(mutableTarget, structuredClone(canonical))
}

/** Project a canonical definition into the location-local transform without editing native files. */
export function projectCanonicalWorkerAgents(
  editor: AgentEditor,
  definitions: readonly AgentSchema.Info[],
  routes?: AgentRouteReader,
) {
  for (const definition of definitions) {
    const id = agentID(definition)
    // The built-in Architect is primary-only for normal conversations, but an explicitly
    // task-bound Architect is a runtime-managed worker and needs the same isolated-worktree
    // projection as other selected agents. Keep all other primary definitions out.
    if (
      isWorkerAgent(id) ||
      (id !== "architect" && definition.mode !== "subagent" && definition.mode !== "all")
    )
      continue
    editor.update(Agent.ID.make(id), (target) => {
      replaceDefinition(target, definition)
      const route = routes?.(id)
      if (route) applyAgentRoute(target, route.route)
    })
  }
}
