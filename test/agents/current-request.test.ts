import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import type { SystemPart } from "@opencode/ai/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { registerProject, resetProjectAliasCache } from "../../src/project-key.ts"
import { TaskRepository } from "../../src/storage.ts"
import { writeProjectAgentSupplement } from "../../src/projects/agent-instructions/store.ts"
import {
  projectAgentSupplementInstructionKey,
  registerProjectAgentInstructionDelivery,
} from "../../src/projects/agent-instructions/delivery.ts"

type Request = {
  sessionID: Session.ID
  agent: string
  system: SystemPart[]
  messages: { role: "system"; content: { type: "text"; text: string }[] }[]
}

test.each(["context", "generate", "compaction"])(
  "%s projects current canonical supplement over a compacted baseline without rewriting history",
  async (kind) => {
    const directory = mkdtempSync(join(tmpdir(), "lazers-current-request-"))
    const repository = new TaskRepository(join(directory, "tasks.sqlite"), directory)
    try {
      const { key } = await registerProject(repository, {
        directory,
        opencodeProjectID: "project-a",
      })
      const hooks = new Map<string, (request: Request) => Effect.Effect<void>>()
      const ctx = {
        session: {
          hook: (name: string, callback: (request: Request) => Effect.Effect<void>) => {
            hooks.set(name, callback)
            return Effect.void
          },
          get: () =>
            Effect.succeed({
              projectID: "project-a",
              agent: "lazers-implementor",
              location: { directory: `${directory}.worktrees/worker` },
            }),
        },
      } as unknown as Pick<Plugin.Context, "session">
      await Effect.runPromise(
        Effect.scoped(registerProjectAgentInstructionDelivery(ctx, repository, "project-a")),
      )
      const hook = hooks.get(kind)
      expect(hook).toBeDefined()
      if (!hook) throw new Error(`Missing ${kind} request hook`)

      writeProjectAgentSupplement(repository, {
        projectKey: key,
        agentID: "lazers-implementor",
        expectedRevision: 0,
        instructions: "current v2",
      })
      const source = `api/${projectAgentSupplementInstructionKey}`
      const old = "owned compacted v1"
      const metadata = {
        experimental: {
          instructions: [
            { key: "native", text: "native rules" },
            { key: source, text: old },
            { key: "agents", text: "AGENTS.md rules" },
          ],
        },
        provider: { keep: true },
      }
      const native: SystemPart = {
        type: "text",
        text: "native agent",
        cache: { type: "ephemeral" },
      }
      const chronological = {
        role: "system" as const,
        content: [{ type: "text" as const, text: "Native delta: current v2 supersedes v1" }],
      }
      const request: Request = {
        sessionID: Session.ID.make("ses_current_request"),
        agent: "lazers-implementor",
        system: [
          native,
          {
            type: "text",
            text: `native rules\n\n${old}\n\nAGENTS.md rules`,
            metadata,
          },
        ],
        messages: [chronological],
      }
      await Effect.runPromise(hook(request))
      const system = request.system.map((part) => part.text).join("\n\n")
      expect(system).toContain("current v2")
      expect(system.split("current v2")).toHaveLength(2)
      expect(system).not.toContain(old)
      expect(system).toContain("native rules\n\nAGENTS.md rules")
      expect(request.system[0]).toBe(native)
      expect(request.system.find((part) => part.metadata === metadata)).toBeDefined()
      expect(request.messages).toEqual([chronological])
      expect(request.messages[0]).toBe(chronological)
      await Effect.runPromise(hook(request))
      expect(request.system.map((part) => part.text).join("\n\n")).toBe(system)

      writeProjectAgentSupplement(repository, {
        projectKey: key,
        agentID: "lazers-implementor",
        expectedRevision: 1,
        instructions: null,
      })
      await Effect.runPromise(hook(request))
      const cleared = request.system.map((part) => part.text).join("\n\n")
      expect(cleared).not.toContain("current v2")
      expect(cleared).not.toContain(old)
      expect(cleared).toContain("native rules\n\nAGENTS.md rules")
      expect(request.messages[0]).toBe(chronological)
    } finally {
      repository.close()
      resetProjectAliasCache()
      rmSync(directory, { recursive: true, force: true })
    }
  },
)
