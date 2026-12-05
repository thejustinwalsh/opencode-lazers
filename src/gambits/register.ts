import { Agent } from "@opencode/schema/agent"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { applyAgentRoute } from "../models/agent-route-apply.ts"
import type { AgentRouteReader } from "../models/agent-route-apply.ts"

type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

/** Research only: every unlisted tool is denied, with write and delegation denials repeated last. */
export const GAMBIT_BUILDER_PERMISSIONS: readonly Rule[] = [
  { action: "*", resource: "*", effect: "deny" },
  ...["read", "grep", "glob", "webfetch", "websearch"].map((action): Rule => ({
    action,
    resource: "*",
    effect: "allow",
  })),
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "*.env.example", effect: "allow" },
  ...["edit", "write", "patch", "bash", "shell", "subagent", "task", "lz-*"].map(
    (action): Rule => ({ action, resource: "*", effect: "deny" }),
  ),
  { action: "lz-complete-gambit-builder", resource: "*", effect: "allow" },
]

const GAMBIT_BUILDER_SYSTEM = `You research the packages and APIs a project actually uses and author concise, source-linked Gambit candidates.

Never edit files, run commands, delegate, change acceptance, or claim observed benefit. The only supported evidence is package/version use, source paths and your cited research. Every new candidate remains an unevaluated candidate; do not invent a positive score.

Use official documentation, migration guides, source, and relevant issue records for the exact package version. If evidence is unavailable, say so and return any independently supported partial candidates.

Build the result in this shape. Follow the delivery instructions on the assignment:
{"selections":[{"packageName":"exact package","packageVersion":"exact version","reason":"why this package/API merits guidance"}],"candidates":[{"gambitID":"stable-lowercase-id","packageName":"exact package","packageVersion":"exact version","apis":["API names used by this project"],"paths":["workspace-relative source paths"],"situation":"when the guidance applies","pitfall":"the specific failure or subtle behavior","action":"the recommended action","example":"small example or empty string","sources":[{"url":"https://...","title":"source title","retrievedAt":"ISO timestamp","appliesTo":"package/version"}]}]}

Only select packages present in the supplied inventory. Do not fabricate versions, imported APIs, paths, citations, migration behavior, or outcomes. Keep each candidate narrow enough to apply independently.`

/** Registers a hidden research child with its own exact route; there is no fallback route. */
export function registerGambitBuilder(
  ctx: Pick<Plugin.Context, "agent">,
  routes?: AgentRouteReader,
) {
  return ctx.agent
    .transform((editor) =>
      editor.update(Agent.ID.make("gambit-builder"), (agent) => {
        agent.name = Agent.Name.make("Gambit Builder")
        agent.description =
          "Researches observed package use and writes evidence-linked Gambit candidates"
        agent.mode = "subagent"
        agent.hidden = true
        agent.system = GAMBIT_BUILDER_SYSTEM
        const assigned = routes?.("gambit-builder")
        if (assigned) applyAgentRoute(agent, assigned.route)
        else delete agent.model
        agent.permissions = GAMBIT_BUILDER_PERMISSIONS.map((rule) => ({ ...rule }))
        delete agent.steps
      }),
    )
    .pipe(Effect.asVoid)
}
