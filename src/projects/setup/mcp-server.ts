import { Database } from "bun:sqlite"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { setupCardHTML } from "./setup-card.ts"
import { projectSetupSummaryIn } from "./summary.ts"
import { projectSetupProgressIn, type ProjectSetupProgress } from "./progress.ts"
import {
  SETUP_MCP_RESOURCE,
  SETUP_MCP_TOOL,
  setupCardSummaryOf,
  type SetupCardSummary,
  type SetupProposal,
  type SetupQuestion,
} from "./mcp-transport.ts"

type SetupStatus = SetupCardSummary & ProjectSetupProgress

const resource = {
  uri: SETUP_MCP_RESOURCE,
  name: "LAZERS project setup",
  description: "Read-only project setup status card.",
  mimeType: "text/html;profile=mcp-app",
}

const tool = {
  name: SETUP_MCP_TOOL,
  description: "Show the current read-only LAZERS project setup status.",
  inputSchema: {
    type: "object",
    properties: {
      question: {
        type: "object",
        description: "An optional bounded question for the owner; this is display-only.",
        properties: {
          prompt: { type: "string", maxLength: 500 },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            items: {
              type: "object",
              properties: {
                label: { type: "string", maxLength: 100 },
                description: { type: "string", maxLength: 300 },
              },
              required: ["label"],
              additionalProperties: false,
            },
          },
        },
        required: ["prompt", "options"],
        additionalProperties: false,
      },
      proposal: {
        type: "object",
        description: "An optional bounded, uncommitted setup proposal for owner review.",
        properties: {
          toolchains: { type: "array", maxItems: 8, items: { type: "string", maxLength: 100 } },
          checks: { type: "array", maxItems: 8, items: { type: "string", maxLength: 100 } },
          audit: { type: "string", enum: ["off", "fallow"] },
        },
        required: ["toolchains", "checks", "audit"],
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  _meta: { ui: { resourceUri: SETUP_MCP_RESOURCE } },
}

function readSummary(): SetupStatus {
  const databasePath = process.env.LAZERS_SETUP_DATABASE
  const projectKey = process.env.LAZERS_SETUP_PROJECT_KEY
  if (!databasePath || !projectKey) throw new Error("Project setup scope is unavailable.")
  const db = new Database(databasePath, { readonly: true, strict: true })
  try {
    return db.transaction(() => {
      const project = db
        .query<{ key: string; code: string; name: string | null }, [string]>(
          "SELECT key,code,name FROM lazers_projects WHERE key=? AND code IS NOT NULL LIMIT 1",
        )
        .get(projectKey)
      if (!project) throw new Error("Project setup status is unavailable.")
      return {
        ...setupCardSummaryOf(
          projectSetupSummaryIn(db, {
            key: project.key,
            code: project.code,
            name: project.name ?? "",
            checkouts: [],
          }),
        ),
        ...projectSetupProgressIn(db, projectKey),
      }
    })()
  } finally {
    db.close()
  }
}

function questionOf(value: unknown): SetupQuestion | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== "object") throw new Error("Invalid setup question.")
  const input = value as { prompt?: unknown; options?: unknown }
  if (
    typeof input.prompt !== "string" ||
    input.prompt.trim().length === 0 ||
    input.prompt.length > 500 ||
    !Array.isArray(input.options) ||
    input.options.length < 2 ||
    input.options.length > 4
  )
    throw new Error("Invalid setup question.")
  const options = input.options.map((option) => {
    if (!option || typeof option !== "object") throw new Error("Invalid setup question.")
    const item = option as { label?: unknown; description?: unknown }
    if (
      typeof item.label !== "string" ||
      item.label.trim().length === 0 ||
      item.label.length > 100 ||
      (item.description !== undefined &&
        (typeof item.description !== "string" || item.description.length > 300))
    )
      throw new Error("Invalid setup question.")
    return {
      label: item.label,
      ...(item.description === undefined ? {} : { description: item.description }),
    }
  })
  return { prompt: input.prompt, options }
}

function proposalOf(value: unknown): SetupProposal | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== "object") throw new Error("Invalid setup proposal.")
  const input = value as { toolchains?: unknown; checks?: unknown; audit?: unknown }
  if (
    !Array.isArray(input.toolchains) ||
    !Array.isArray(input.checks) ||
    input.toolchains.length > 8 ||
    input.checks.length > 8 ||
    (input.audit !== "off" && input.audit !== "fallow") ||
    [...input.toolchains, ...input.checks].some(
      (item) => typeof item !== "string" || item.trim().length === 0 || item.length > 100,
    )
  )
    throw new Error("Invalid setup proposal.")
  return {
    toolchains: input.toolchains,
    checks: input.checks,
    audit: input.audit,
  }
}

const server = new Server(
  { name: "lazers-setup", version: "0.3.8" },
  { capabilities: { resources: {}, tools: {} } },
)
server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [resource] }))
server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
  if (params.uri !== SETUP_MCP_RESOURCE) throw new Error("Unknown setup resource.")
  return { contents: [{ ...resource, text: setupCardHTML }] }
})
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool] }))
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (params.name !== SETUP_MCP_TOOL) {
    return { isError: true, content: [{ type: "text", text: "Unknown setup tool." }] }
  }
  try {
    const question = questionOf(params.arguments?.question)
    const proposal = proposalOf(params.arguments?.proposal)
    const summary = readSummary()
    const counts = summary.proofCounts
    return {
      content: [
        {
          type: "text",
          text: `${summary.name}: ${summary.state}; ${counts.proven}/${counts.total} proofs proven. Run /lz-setup to configure or repair verification.`,
        },
      ],
      structuredContent:
        question === undefined && proposal === undefined
          ? summary
          : {
              ...summary,
              ...(question === undefined ? {} : { question }),
              ...(proposal === undefined ? {} : { proposal }),
            },
      _meta: { ui: { resourceUri: SETUP_MCP_RESOURCE } },
    }
  } catch {
    return {
      isError: true,
      content: [{ type: "text", text: "LAZERS setup status is temporarily unavailable." }],
    }
  }
})
await server.connect(new StdioServerTransport())
