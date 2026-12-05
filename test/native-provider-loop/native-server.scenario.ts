import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { withNativeServer } from "./native-server.fixture.ts"
import { RECEIPT_PATH, WRITE_TOOL } from "./native-host.fixture.ts"

describe("OpenCode native ServerFetch transport", () => {
  test("serves real service discovery and native session/tool requests through the public router", async () => {
    await withNativeServer(async (client, fixture) => {
      let primaryReplies = 0
      fixture.provider.respondWith((request) => {
        if (request.kind !== "primary")
          return { kind: "text", text: "Native auxiliary request handled." }
        primaryReplies += 1
        if (primaryReplies === 1)
          return {
            kind: "tool",
            name: WRITE_TOOL,
            id: "call-native-server-write-1",
            input: { content: "written through ServerFetch" },
          }
        return { kind: "text", text: "The ServerFetch receipt is written and verified." }
      })

      const skills = await client.skill.list({ location: { directory: fixture.root } })
      const delivery = skills.data.filter((skill) => skill.id === "lz-gh-stack")
      expect(delivery).toHaveLength(1)
      expect(delivery[0]?.content).toBe(
        (
          await readFile(new URL("../../src/guidance/planning-github.md", import.meta.url), "utf8")
        ).trim(),
      )

      const { Service } = await import("@opencode/client/service")
      const discovered = await Service.discover({ version: fixture.version })
      const session = await client.session.create({
        location: { directory: fixture.root },
        agent: "build",
        model: { id: "fixture", providerID: "lazers-native-test" },
      })
      await client.experimental.session.skill({
        sessionID: session.id,
        id: "lz-gh-stack",
        resume: false,
      })
      await client.session.prompt({
        sessionID: session.id,
        text: "Write the native receipt through the registered tool and confirm it.",
      })
      await client.experimental.session.wait({ sessionID: session.id })
      const messages = await client.message.list({ sessionID: session.id, limit: 100 })
      const info = await client.server.info()
      const primaryRequests = fixture.provider.requests.filter(
        (request) => request.sessionID === session.id && request.kind === "primary",
      )

      expect(info).toMatchObject({ version: fixture.version, pid: process.pid })
      expect(discovered).toMatchObject({ url: fixture.endpoint, auth: undefined })
      expect(
        fixture.requests.filter((request) => request.path === "/api/info").length,
      ).toBeGreaterThan(1)
      expect(primaryRequests).toHaveLength(2)
      expect(JSON.stringify(primaryRequests[0]?.prompt)).toContain(
        "Adopt and operate a dependent stack",
      )
      expect(fixture.provider.requests.map((request) => [request.sessionID, request.kind])).toEqual(
        fixture.provider.modelRequests.map((request) => [request.sessionID, request.kind]),
      )
      expect(fixture.provider.modelRequests.some((request) => request.kind === "title")).toBe(true)
      expect(JSON.stringify(primaryRequests[1]?.prompt)).toContain(
        "receipt written: written through ServerFetch",
      )
      expect(fixture.provider.toolEffects).toHaveLength(1)
      expect(fixture.provider.toolEffects[0]).toMatchObject({
        sessionID: session.id,
        agent: "build",
        callID: "call-native-server-write-1",
        directory: fixture.root,
        content: "written through ServerFetch",
      })
      expect(await readFile(`${fixture.root}/${RECEIPT_PATH}`, "utf8")).toBe(
        "written through ServerFetch",
      )
      const toolParts = messages.data.flatMap((message) =>
        message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
      )
      expect(toolParts).toHaveLength(1)
      expect(toolParts[0]?.id).toBe("call-native-server-write-1")
      expect(toolParts[0]?.state.status).toBe("completed")
      expect(JSON.stringify(toolParts[0]?.state)).toContain(
        "receipt written: written through ServerFetch",
      )
      expect(
        messages.data
          .filter((message) => message.type === "assistant")
          .flatMap((message) =>
            message.content.filter((part) => part.type === "text").map((part) => part.text),
          ),
      ).toContain("The ServerFetch receipt is written and verified.")
    })
  })
})
