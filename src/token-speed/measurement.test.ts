import { expect, test } from "bun:test"
import { measure } from "./measurement.ts"
import type { Message, Snapshot } from "./measurement.ts"

const assistant = (over: Partial<Message> = {}): Message => ({
  id: "m1",
  type: "assistant",
  time: { created: 1_000 },
  ...over,
})
const snapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  server: "sidecar",
  session: "s1",
  connected: true,
  running: false,
  messages: [],
  ...over,
})
const queuedInput: Message = { id: "u2", type: "user" }

// The review finding on PR #89: the host materializes steered and queued input into the
// synced list before delivery, so a prompt sent mid-stream must not discard the request
// that is still streaming. Each case below fails on that bug or a mutation that removes
// its guard, and passes on the fix.

test("a prompt steered mid-stream keeps measuring the request that is still streaming", () => {
  const value = measure(
    snapshot({
      running: true,
      messages: [
        assistant({ time: { created: 1_000 }, content: [{ type: "text", text: "abcdefgh" }] }),
        queuedInput,
      ],
    }),
    5_000,
  )
  expect(value).toEqual({
    status: "streaming",
    approximate: true,
    output: 2,
    reasoning: 0,
    total: 2,
    rate: 0.5,
    duration: 4,
  })
})

test("input queued after a terminal request is the next request, not its tail", () => {
  const value = measure(
    snapshot({
      running: true,
      messages: [
        assistant({
          time: { created: 1_000, streamed: 3_000 },
          tokens: { output: 8, reasoning: 0 },
        }),
        queuedInput,
      ],
    }),
    9_000,
  )
  expect(value).toEqual({ status: "waiting", approximate: true })
})

test("steered input during live tool work keeps the request and its final rate", () => {
  const value = measure(
    snapshot({
      running: true,
      messages: [
        assistant({
          time: { created: 1_000, streamed: 2_000 },
          tokens: { output: 40, reasoning: 0 },
          content: [{ type: "tool", state: { status: "running" } }],
        }),
        queuedInput,
      ],
    }),
    9_000,
  )
  expect(value).toEqual({
    status: "tools",
    approximate: false,
    output: 40,
    reasoning: 0,
    total: 40,
    rate: 40,
    duration: 1,
  })
})

test("a completed request without a stream end is unavailable, never completed-based", () => {
  // `completed` includes tool settlement; using it as the end would invent a duration.
  const value = measure(
    snapshot({
      running: false,
      messages: [
        assistant({
          time: { created: 1_000, completed: 9_000 },
          tokens: { output: 10, reasoning: 0 },
        }),
      ],
    }),
    99_000,
  )
  expect(value).toEqual({
    status: "unavailable",
    approximate: true,
    output: 0,
    reasoning: 0,
    total: 0,
  })
})

test("the live estimate counts Unicode code points, not UTF-16 units", () => {
  // "😀" is one code point across two units; counting units would overestimate.
  const value = measure(
    snapshot({
      running: true,
      messages: [
        assistant({ time: { created: 1_000 }, content: [{ type: "text", text: "abcd😀" }] }),
      ],
    }),
    5_000,
  )
  expect(value).toEqual({
    status: "streaming",
    approximate: true,
    output: 1.25,
    reasoning: 0,
    total: 1.25,
    rate: 0.3125,
    duration: 4,
  })
})

test("invalid provider counters fall back to the text estimate", () => {
  const value = measure(
    snapshot({
      running: false,
      messages: [
        assistant({
          time: { created: 1_000, streamed: 2_000 },
          tokens: { output: -5, reasoning: 0 },
          content: [{ type: "text", text: "abcd" }],
        }),
      ],
    }),
    9_000,
  )
  expect(value).toEqual({
    status: "done",
    approximate: true,
    output: 1,
    reasoning: 0,
    total: 1,
    rate: 1,
    duration: 1,
  })
})

test("only the messages after the last assistant bound the request", () => {
  // An earlier request's idle marker must not make the new one terminal.
  const value = measure(
    snapshot({
      running: true,
      messages: [
        assistant({ id: "a0", time: { created: 0 }, content: [{ type: "text", text: "old" }] }),
        { id: "i0", type: "idle", outcome: "succeeded" },
        assistant({ id: "a1", time: { created: 1_000 }, content: [{ type: "text", text: "new" }] }),
      ],
    }),
    3_000,
  )
  expect(value).toEqual({
    status: "streaming",
    approximate: true,
    output: 0.75,
    reasoning: 0,
    total: 0.75,
    rate: 0.375,
    duration: 2,
  })
})
