import type { Plugin } from "@opencode/plugin/effect"
import { fileURLToPath } from "node:url"
import { checkEnvironment } from "../../runner/checks.ts"
import type { ProjectSetupSummary } from "../contract.ts"

/** The one native MCP server registered for a loaded LAZERS project. */
export const SETUP_MCP_SERVER = "lazers-setup"
/** The MCP Apps resource attached to the read-only setup tool. */
export const SETUP_MCP_RESOURCE = "ui://lazers/setup"
/** One tool serves both the initial card and an explicit Refresh action. */
export const SETUP_MCP_TOOL = "setup_preview"

/** Deliberately excludes project paths, profile documents, command output and usage data. */
export type SetupCardSummary = Pick<
  ProjectSetupSummary,
  "name" | "state" | "revision" | "proofCounts"
>

export type SetupQuestion = {
  prompt: string
  options: readonly { label: string; description?: string }[]
}

export type SetupProposal = {
  toolchains: readonly string[]
  checks: readonly string[]
  audit: "off" | "fallow"
}

export function setupCardSummaryOf(summary: ProjectSetupSummary): SetupCardSummary {
  return {
    name: summary.name,
    state: summary.state,
    revision: summary.revision,
    proofCounts: summary.proofCounts,
  }
}

/** OpenCode loads the plugin from dist/server.js; the companion MCP entry sits beside it. */
function setupMcpCommand(): string[] | undefined {
  const bun = Bun.which("bun", { PATH: checkEnvironment().PATH ?? "" })
  return bun ? [bun, fileURLToPath(new URL("./setup-mcp.js", import.meta.url))] : undefined
}

type SetupMcpContext = Pick<Plugin.Context, "mcp">

/** Register one project-scoped, read-only native MCP App. */
export function registerSetupMcp(
  ctx: SetupMcpContext,
  input: { databasePath: string; projectKey: string },
) {
  const command = setupMcpCommand()
  return ctx.mcp.transform((editor) => {
    if (!command) return
    editor.set(SETUP_MCP_SERVER, {
      type: "local",
      command,
      environment: {
        LAZERS_SETUP_DATABASE: input.databasePath,
        LAZERS_SETUP_PROJECT_KEY: input.projectKey,
      },
      protocol: "auto",
      timeout: { startup: 5_000, catalog: 5_000, execution: 5_000 },
    })
  })
}
