import { expect, test } from "bun:test"
import type { CodeReviewDraft, CodeReviewThread } from "../../discussions/contract.ts"
import type { ReviewDiscussionsTransport } from "./transport.ts"
import type { DiscussHost } from "./draft-routing.ts"
import { prepareDiscussionDraft } from "./draft-preparation.ts"

const thread = {
  id: "11111111-1111-4111-8111-111111111111",
  anchor: {
    source: { path: "src/a.ts", side: "base", comparisonID: "a".repeat(64) },
    range: { startLine: 2, endLine: 2, startCol: 1, endCol: 4 },
    excerpt: "old quote",
    createdAt: 1,
  },
} as unknown as CodeReviewThread

function draft(session: CodeReviewDraft["session"]): CodeReviewDraft {
  return {
    session,
    reference: {
      kind: "code-review",
      threadID: thread.id,
      comparisonID: "a".repeat(64),
      source: thread.anchor.source,
      range: thread.anchor.range,
      taskReference: "LZ-1",
      href: `.lazers/tasks/project/LZ-1?review=${thread.id}&comparison=${"a".repeat(64)}`,
      label: "LZ-1 · src/a.ts",
    },
    quote: "server quote",
    note: "server note",
  }
}

function host() {
  const attached: unknown[] = []
  const value: DiscussHost = {
    currentSession: () => ({ server: "server", id: "architect" }),
    screen: () =>
      ({
        composer: {
          quotable: () => true,
          attach: (part: unknown) => attached.push(part),
          focus: () => {},
        },
      }) as never,
    openSession: () => {},
    routed: async () => {},
    signal: new AbortController().signal,
  }
  return { value, attached }
}

test("draft preparation attaches the server quote and issued href without sending", async () => {
  const discussionTransport = {
    prepareDraft: async () => draft({ status: "available", sessionID: "architect" }),
  } as unknown as ReviewDiscussionsTransport
  const routed = host()
  const message = await prepareDiscussionDraft({
    discussions: discussionTransport,
    host: routed.value,
    serverID: "server",
    thread,
    intent: "ask",
    title: "Task",
    origin: "review",
    signal: new AbortController().signal,
  })

  expect(message).toContain("Review and send it")
  expect(routed.attached).toHaveLength(2)
  expect(routed.attached[0]).toMatchObject({ href: expect.stringContaining("?review=") })
  expect(routed.attached[1]).toMatchObject({ text: "server quote" })
})

test("draft preparation keeps unavailable Architect destinations explicit", async () => {
  const discussionTransport = {
    prepareDraft: async () => draft({ status: "unavailable", reason: "session-unavailable" }),
  } as unknown as ReviewDiscussionsTransport
  const routed = host()
  const message = await prepareDiscussionDraft({
    discussions: discussionTransport,
    host: routed.value,
    serverID: "server",
    thread,
    intent: "request-fix",
    title: "Task",
    origin: "review",
    signal: new AbortController().signal,
  })
  expect(message).toContain("discussion and its comments remain saved")
  expect(routed.attached).toHaveLength(0)
})
