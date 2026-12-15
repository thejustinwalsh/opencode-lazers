import { expect, test } from "bun:test"
import { withNativeServer } from "./native-server.fixture.ts"
import { codeModeCall, EXECUTE_TOOL, NATIVE_MODEL, waitFor } from "./native-scheduler-support.ts"

/**
 * The compiled-plugin variant proves the real OpenCode service can expose the
 * optional setup MCP companion to a deterministic model. The iframe rendering
 * remains covered by setup-card.test.ts.
 */
test("native mock model can inspect the optional project setup MCP card", async () => {
  await withNativeServer(
    async (client, fixture) => {
      let calls = 0
      const profile = {
        toolchains: [],
        verify: [{ id: "readme", command: "test -s README.md" }],
        fix: [],
        env: [],
        audit: "off",
        source: { include: ["README.md"], exclude: [] },
      }
      fixture.provider.respondWith((request) => {
        if (request.kind !== "primary") return { kind: "text", text: "Auxiliary request handled." }
        calls += 1
        if (calls === 1) {
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-setup-preview",
            input: { code: 'return await tools["lazers-setup"].setup_preview({});' },
          }
        }
        if (calls === 2)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-profile-set",
            input: codeModeCall("lz-project-profile", {
              mode: "set",
              profile,
              reason: "Native setup MCP verification",
            }),
          }
        if (calls === 3)
          return {
            kind: "tool",
            name: EXECUTE_TOOL,
            id: "call-setup-result",
            input: { code: 'return await tools["lazers-setup"].setup_preview({});' },
          }
        return { kind: "text", text: "The saved verification result is available." }
      })
      const session = await client.session.create({
        location: { directory: fixture.root },
        agent: "build",
        model: NATIVE_MODEL,
      })
      await client.session.prompt({
        sessionID: session.id,
        text: "Inspect the project setup card and report whether it is available.",
      })
      await client.experimental.session.wait({ sessionID: session.id })
      const setupExecution = await waitFor(
        () =>
          fixture.provider.toolExecutions.find(
            (execution) => execution.callID === "call-setup-preview",
          ),
        "the setup MCP tool execution",
      )
      expect(setupExecution.content).toContain("no-profile")
      expect(fixture.provider.toolExecutions).toContainEqual(
        expect.objectContaining({
          callID: "call-setup-preview",
          status: "completed",
        }),
      )
      const profileExecution = await waitFor(
        () =>
          fixture.provider.toolExecutions.find(
            (execution) => execution.callID === "call-profile-set",
          ),
        "the native profile-set execution",
      )
      expect(profileExecution.tool).toBe(EXECUTE_TOOL)
      expect(profileExecution.status).toBe("completed")
      expect(profileExecution.content).toContain("verify:readme")
      expect(profileExecution.content).toContain("test -s README.md")
      expect(profileExecution.content).toContain("proven")
      const result = await waitFor(
        () =>
          fixture.provider.toolExecutions.find(
            (execution) => execution.callID === "call-setup-result",
          ),
        "the saved setup MCP result",
      )
      expect(result.status).toBe("completed")
      const blocks = JSON.parse(result.content ?? "[]") as { text: string }[]
      expect(JSON.parse(blocks[0]?.text ?? "{}")).toMatchObject({
        state: "active",
        revision: 1,
        savedChecks: [{ id: "readme", command: "test -s README.md", outcome: "proven" }],
      })
      expect(calls).toBe(4)
    },
    undefined,
    "sample",
    { compiledPlugin: true, setupMcpApp: true },
  )
})
