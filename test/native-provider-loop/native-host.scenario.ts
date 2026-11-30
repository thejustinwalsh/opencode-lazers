import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import {
  createSession,
  promptAndWait,
  RECEIPT_PATH,
  sessionMessages,
  withNativeProviderHost,
  WRITE_TOOL,
} from "./native-host.fixture.ts"

describe("OpenCode native provider loop", () => {
  test("runs a registered tool and returns its real result to the next model request", async () => {
    await withNativeProviderHost(async (host, fixture) => {
      const marker = "native-loop-prompt-31"
      let primaryReplyCount = 0
      fixture.provider.respondWith((request) => {
        if (request.kind !== "primary")
          return { kind: "text", text: "Native auxiliary request handled." }
        primaryReplyCount += 1
        if (primaryReplyCount === 1)
          return {
            kind: "tool",
            name: WRITE_TOOL,
            id: "call-native-write-1",
            input: { content: "written by the native session" },
          }
        if (primaryReplyCount === 2)
          return { kind: "text", text: "The receipt is written and verified." }
        return { kind: "text", text: "Unexpected extra primary request; the test must fail." }
      })
      const session = await createSession(host, fixture.root)

      await promptAndWait(host, session.id, `Write the native receipt. Mark: ${marker}.`)

      const mainRequests = fixture.provider.requests.filter(
        (request) => request.sessionID === session.id && request.kind === "primary",
      )
      const messages = await sessionMessages(host, session.id)
      expect(fixture.provider.unclassifiedRequests).toEqual([])
      expect(fixture.provider.unscriptedRequests).toEqual([])
      expect(mainRequests).toHaveLength(2)
      expect(mainRequests.every((request) => request.providerID === "lazers-native-test")).toBe(
        true,
      )
      expect(mainRequests.every((request) => request.modelID === "fixture")).toBe(true)
      expect(fixture.provider.requests.map((request) => [request.sessionID, request.kind])).toEqual(
        fixture.provider.modelRequests.map((request) => [request.sessionID, request.kind]),
      )
      expect(fixture.provider.modelRequests.some((request) => request.kind === "title")).toBe(true)
      expect(JSON.stringify(mainRequests[0]?.prompt)).toContain(marker)
      expect(JSON.stringify(mainRequests[1]?.prompt)).toContain(marker)
      expect(JSON.stringify(mainRequests[1]?.prompt)).toContain(
        "receipt written: written by the native session",
      )
      expect(fixture.provider.toolEffects).toHaveLength(1)
      expect(fixture.provider.toolEffects[0]).toMatchObject({
        sessionID: session.id,
        agent: "build",
        callID: "call-native-write-1",
        directory: fixture.root,
        file: `${fixture.root}/${RECEIPT_PATH}`,
        content: "written by the native session",
      })
      expect(await readFile(`${fixture.root}/${RECEIPT_PATH}`, "utf8")).toBe(
        "written by the native session",
      )

      const toolParts = messages.data.flatMap((message) =>
        message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
      )
      expect(toolParts).toHaveLength(1)
      expect(toolParts[0]?.id).toBe("call-native-write-1")
      expect(toolParts[0]?.state.status).toBe("completed")
      expect(JSON.stringify(toolParts[0]?.state)).toContain(
        "receipt written: written by the native session",
      )
      expect(
        messages.data
          .filter((message) => message.type === "assistant")
          .flatMap((message) =>
            message.content.filter((part) => part.type === "text").map((part) => part.text),
          ),
      ).toContain("The receipt is written and verified.")
    })
  })
})
