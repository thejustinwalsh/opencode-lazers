import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import type { HostMessage } from "../../src/core/host-messages.ts"
import { HOST_MESSAGE_PAGE_SIZE } from "../../src/core/host-messages.ts"
import {
  trajectoryTranscriptSource,
  type TrajectoryHostRuntime,
} from "../../src/streams/sources/trajectory-host.ts"
import { eventFromTranscript } from "../../src/trajectory-panel/rows.ts"
import { idleMessages, message, panelData, rawTranscript, sessionID, timeline } from "./fixture.ts"

test("registered host pager emits bounded proof in both directions, not across host-page edges", async () => {
  const db = new Database(":memory:")
  db.run("CREATE TABLE transcript_sessions(project_directory TEXT, session_id TEXT, cursor TEXT)")
  let all: HostMessage[] = idleMessages()
  const requests: number[] = []
  const runtime: TrajectoryHostRuntime = {
    databasePath: ":memory:",
    read: (run) => run(db),
    effortDetail: async () => undefined,
    touchEffort() {},
    messages: {
      message: {
        async list(input: { limit: number; cursor?: string }) {
          requests.push(input.limit)
          const [direction, n] = input.cursor?.split(":") ?? ["f", "0"]
          const at = Number(n)
          const lo = direction === "b" ? Math.max(0, at - input.limit) : at
          const hi = direction === "b" ? at : Math.min(all.length, lo + input.limit)
          return {
            data: all.slice(lo, hi),
            cursor: hi > lo ? { next: `f:${hi}`, previous: `b:${lo}` } : {},
          }
        },
      },
    } as unknown as TrajectoryHostRuntime["messages"],
  }
  const pager = trajectoryTranscriptSource.open(
    {
      projectDirectory: "/test",
      taskID: "t",
      sessionID,
      scope: { kind: "project", sessionID: "owner" },
    },
    runtime,
    { window: 120 },
  )
  const read = async (from: "head" | "tail") => {
    const frame = await pager.page({
      from,
      direction: from === "tail" ? "before" : "after",
      limit: 120,
      signal: new AbortController().signal,
    })
    const owner = panelData().report!.attempts[0]!
    return panelData(frame.rows.map((row) => eventFromTranscript(rawTranscript([...row]), owner)))
  }
  try {
    expect(timeline(await read("head")).breaks).toHaveLength(1)
    expect(timeline(await read("tail")).breaks).toHaveLength(1)
    all = [
      ...Array.from({ length: HOST_MESSAGE_PAGE_SIZE - 1 }, (_, i) =>
        message(`hidden-${i}`, "system", i),
      ),
      ...idleMessages(),
    ]
    expect(timeline(await read("head")).breaks).toEqual([])
    expect(timeline(await read("tail")).breaks).toEqual([])
    expect(Math.max(...requests)).toBe(HOST_MESSAGE_PAGE_SIZE)
    // Re-reading after reconnect has no saved coverage to leak when the native endpoint disappears.
    all = [idleMessages()[0]!]
    expect(timeline(await read("head")).breaks).toEqual([])
    expect(timeline(await read("tail")).breaks).toEqual([])
  } finally {
    db.close()
  }
})
