import { expect, test } from "bun:test"
import { makeFixture } from "../../test/trajectory/fixture.ts"
import {
  hostMessageAnchor,
  installHostMessageSchema,
  latestTurn,
  newMessages,
  firstCompletedStepAfter,
  precedesInSession,
  trailingAssistants,
  sessionToolCount,
  type HostMessageClient,
} from "./host-messages.ts"
import { hostPageOf } from "../../test/host-list-fake.ts"

/** Opaque cursors: the cursor is the offset of the first message of the page it selects. */
function fakeHost(messages: { id: string }[]) {
  const calls: Array<{ cursor?: string; order?: string; limit?: number }> = []
  const client = {
    message: {
      list: async (input: { cursor?: string; order?: string; limit?: number }) => {
        calls.push({ cursor: input.cursor, order: input.order, limit: input.limit })
        return hostPageOf(messages, input)
      },
    },
  } as unknown as HostMessageClient
  return { client, calls, messages }
}

async function drain(iterator: AsyncGenerator<readonly { id: string }[]>) {
  const ids: string[] = []
  for await (const page of iterator) ids.push(...page.map((message) => message.id))
  return ids
}

test("reads each page once, then only the tail page and newer messages", async () => {
  const fixture = makeFixture()
  try {
    const repository = fixture.store.repository
    installHostMessageSchema(repository)
    const host = fakeHost(Array.from({ length: 120 }, (_, index) => ({ id: `m${index}` })))
    expect((await drain(newMessages(repository, host.client, "ses", 50))).length).toBe(120)
    expect(host.calls.length).toBe(3)

    host.calls.length = 0
    host.messages.push({ id: "m120" })
    const second = await drain(newMessages(repository, host.client, "ses", 50))
    // One page: the 20-message tail plus the new message; never the first 100.
    expect(second).toEqual(host.messages.slice(100).map((message) => message.id))
    expect(host.calls.length).toBe(1)
    expect(hostMessageAnchor(repository, "ses")).toBe("100")
  } finally {
    fixture.close()
  }
})

test("a consumer that stops early keeps its page for the next read", async () => {
  const fixture = makeFixture()
  try {
    const repository = fixture.store.repository
    installHostMessageSchema(repository)
    const host = fakeHost(Array.from({ length: 120 }, (_, index) => ({ id: `m${index}` })))
    const iterator = newMessages(repository, host.client, "ses", 50)
    await iterator.next()
    await iterator.return({ tools: 0 })
    expect(hostMessageAnchor(repository, "ses")).toBeUndefined()
  } finally {
    fixture.close()
  }
})

test.each([false, true])(
  "a late page cannot reopen a closed repository (nonempty=%s)",
  async (nonempty) => {
    const fixture = makeFixture()
    const release = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    try {
      const repository = fixture.store.repository
      installHostMessageSchema(repository)
      const host = fakeHost(nonempty ? [{ id: "late" }] : [])
      const list = host.client.message.list.bind(host.client.message)
      host.client.message.list = async (input) => {
        entered.resolve()
        await release.promise
        return list(input)
      }
      const read = newMessages(repository, host.client, "ses").next()
      await entered.promise
      repository.close()
      release.resolve()
      await expect(read).rejects.toThrow("Host message reader was retired")
      expect(repository.isClosed).toBe(true)
    } finally {
      release.resolve()
      fixture.close()
    }
  },
)

test("retirement while consuming a page leaves its cursor unchanged", async () => {
  const fixture = makeFixture()
  try {
    const repository = fixture.store.repository
    installHostMessageSchema(repository)
    const host = fakeHost([{ id: "first" }, { id: "second" }])
    let current = true
    const iterator = newMessages(repository, host.client, "ses", 1, {
      isCurrent: () => current,
    })
    expect((await iterator.next()).done).toBe(false)
    current = false
    await expect(iterator.next()).rejects.toThrow("Host message reader was retired")
    expect(hostMessageAnchor(repository, "ses")).toBeUndefined()
    expect(host.calls).toHaveLength(1)
    expect(repository.isClosed).toBe(false)
  } finally {
    fixture.close()
  }
})

test("latestTurn is one descending page of one", async () => {
  const host = fakeHost([{ id: "a" }, { id: "b" }])
  expect((await latestTurn(host.client, "ses"))?.id).toBe("b")
  expect(host.calls).toEqual([{ cursor: undefined, order: "desc", limit: 1 }])
})

test("the tool tally counts each message once though the tail page is delivered again", async () => {
  const fixture = makeFixture()
  try {
    const repository = fixture.store.repository
    installHostMessageSchema(repository)
    const tool = { type: "tool" }
    const messages = Array.from({ length: 120 }, (_, index) => ({
      id: `m${index}`,
      type: "assistant",
      content: index % 2 === 0 ? [tool, tool] : [],
    }))
    const host = fakeHost(messages)
    expect(await sessionToolCount(repository, host.client, "ses")).toBe(120)
    expect(await sessionToolCount(repository, host.client, "ses")).toBe(120)
    host.messages.push({ id: "m120", type: "assistant", content: [tool] } as never)
    expect(await sessionToolCount(repository, host.client, "ses")).toBe(121)
    // The tally keeps its own cursor: the default reader still starts from the beginning.
    expect(hostMessageAnchor(repository, "ses")).toBeUndefined()
  } finally {
    fixture.close()
  }
})

test("a generation 1 cursor table gains the tool tally column and keeps its rows", () => {
  const fixture = makeFixture()
  try {
    const repository = fixture.store.repository
    repository.atomic((db) => {
      db.exec(`
        DROP TABLE IF EXISTS host_message_cursors;
        CREATE TABLE host_message_cursors (
          project_directory TEXT NOT NULL, session_id TEXT NOT NULL, anchor TEXT,
          updated_at INTEGER NOT NULL, PRIMARY KEY(project_directory, session_id)
        ) WITHOUT ROWID;
        INSERT INTO host_message_cursors VALUES('${repository.projectDirectory}','old','50',1);
        UPDATE schema_modules SET generation=1 WHERE module='host-messages';
      `)
    })
    installHostMessageSchema(repository)
    expect(hostMessageAnchor(repository, "old")).toBe("50")
    const columns = repository.read((db) =>
      db.query<{ name: string }, []>("PRAGMA table_info(host_message_cursors)").all(),
    )
    expect(columns.map((column) => column.name)).toContain("tool_count")
  } finally {
    fixture.close()
  }
})

test("trailingAssistants pages past the first page by cursor alone", async () => {
  const messages = [
    { id: "u", type: "user" },
    ...Array.from({ length: 5 }, (_, index) => ({ id: `a${index}`, type: "assistant" })),
  ]
  const host = fakeHost(messages)
  const found = await trailingAssistants(host.client, "ses", 2)
  expect(found.map((message) => message.id)).toEqual(["a0", "a1", "a2", "a3", "a4"])
  expect(host.calls.map((call) => [call.order, call.cursor])).toEqual([
    ["desc", undefined],
    [undefined, "d:2"],
    [undefined, "d:4"],
  ])
})

test("trailingAssistants reads the completed execution across a trailing idle page", async () => {
  const messages = [
    { id: "u", type: "user" },
    { id: "tool-step", type: "assistant" },
    { id: "reply", type: "assistant" },
    { id: "completed", type: "idle" },
  ]
  const host = fakeHost(messages)
  const found = await trailingAssistants(host.client, "ses", 1)
  expect(found.map((message) => message.id)).toEqual(["tool-step", "reply"])
  expect(host.calls.map((call) => [call.order, call.cursor])).toEqual([
    ["desc", undefined],
    [undefined, "d:1"],
    [undefined, "d:2"],
    [undefined, "d:3"],
  ])
})

test("trailingAssistants never borrows a reply from the previous execution", async () => {
  const previous = [
    { id: "u", type: "user" },
    { id: "old-reply", type: "assistant" },
    { id: "old-idle", type: "idle" },
  ]
  const host = fakeHost([
    ...previous,
    { id: "new-reply", type: "assistant" },
    { id: "new-idle", type: "idle" },
  ])
  expect((await trailingAssistants(host.client, "ses", 1)).map((message) => message.id)).toEqual([
    "new-reply",
  ])
  const empty = fakeHost([...previous, { id: "empty-execution", type: "idle" }])
  expect(await trailingAssistants(empty.client, "ses", 1)).toEqual([])
})

test("precedesInSession pages past the first page by cursor alone", async () => {
  const messages = [
    { id: "early", type: "user" },
    ...Array.from({ length: 4 }, (_, index) => ({ id: `x${index}`, type: "assistant" })),
    { id: "late", type: "assistant" },
  ]
  const host = fakeHost(messages)
  const early = (message: { id: string }) => message.id === "early"
  expect(await precedesInSession(host.client, "ses", early, "late", 2)).toBe(true)
  expect(host.calls.length).toBe(3)
})

test("the first completed step after a message is found from the tail; none is unfinished or earlier", async () => {
  const step = (id: string, created: number, completed?: number) => ({
    id,
    type: "assistant",
    time: { created, ...(completed ? { completed } : {}) },
  })
  const host = fakeHost([
    step("before", 1, 2),
    { id: "steer", type: "synthetic", time: { created: 3 } },
    { id: "other", type: "synthetic", time: { created: 4 } },
    step("first", 5, 6),
    step("second", 7, 8),
    step("running", 9),
  ] as never)
  expect(await firstCompletedStepAfter(host.client, "ses", "steer", 2)).toEqual({
    messageID: "first",
    at: 5,
  })
  expect(await firstCompletedStepAfter(host.client, "ses", "running", 2)).toBeUndefined()
  expect(await firstCompletedStepAfter(host.client, "ses", "absent", 2)).toBeUndefined()
})
