/**
 * The token-speed core: a pure measurement of one session's latest assistant request, projected
 * from the host's synced session data.
 *
 * Snapshots replace prior values, so a replayed event never accumulates into a counter, and no
 * history is kept: only structure, timestamps and token counts are read, never prompt text.
 */

/** One synced content part, projected to the fields the measurement reads. */
export interface ContentPart {
  type: string
  text?: string
  state?: { status: string }
}

/** One synced message, projected to the fields the measurement reads. */
export interface Message {
  id: string
  type: string
  time?: { created: number; streamed?: number; completed?: number }
  model?: { providerID: string; id: string }
  content?: readonly ContentPart[]
  tokens?: { output: number; reasoning: number }
  error?: unknown
  outcome?: string
}

/** What the session header shows: the request's state, its rate and where its numbers came from. */
export type Status =
  | "waiting"
  | "streaming"
  | "tools"
  | "done"
  | "interrupted"
  | "failed"
  | "disconnected"
  | "unavailable"

/** One read of the host's synced data for one session. */
export interface Snapshot {
  server: string
  session: string
  connected: boolean
  running: boolean
  messages: readonly Message[]
}

export interface Measurement {
  status: Status
  /** True while the rate is estimated from text length instead of provider counters. */
  approximate: boolean
  /** Tokens per second over the whole request, including the wait before the first token. */
  rate?: number
  /** Seconds from request dispatch to stream end. Absent until the stream ends or is live. */
  duration?: number
  output?: number
  reasoning?: number
  total?: number
  model?: string
}

/** Unicode code points of one string: the estimate's unit, not a tokenizer. */
const codePointLength = (text: string) => {
  let length = 0
  for (let index = 0; index < text.length; index += 1) {
    length += 1
    // A surrogate pair is one code point: skip the low half that follows a high one.
    const code = text.charCodeAt(index)
    if (code >= 0xd8_00 && code <= 0xdb_ff) index += 1
  }
  return length
}

/** Unicode code points of every text part of one kind. */
const textLength = (message: Message, kind: string) => {
  let length = 0
  for (const part of message.content ?? []) {
    if (part.type === kind && part.text) length += codePointLength(part.text)
  }
  return length
}

const validCount = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value >= 0

/**
 * Measure the latest assistant request of one synced snapshot. `now` is the clock the caller
 * owns. The result replaces any prior one; a missing or inconsistent timestamp or counter yields
 * `unavailable` rather than a plausible rate.
 */
export function measure(snapshot: Snapshot, now: number): Measurement {
  const { messages } = snapshot
  let assistant: Message | undefined
  let newerInput = false
  let idle: Message | undefined
  // One pass from the end: the last assistant message is the request, and only the messages
  // after it matter — a newer prompt, or the execution's idle marker.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.type === "assistant") {
      assistant = message
      break
    }
    if (message.type === "user" || message.type === "synthetic") newerInput = true
    else if (message.type === "idle" && idle === undefined) idle = message
  }
  const resting = snapshot.connected ? "waiting" : "disconnected"
  if (!assistant) return { status: resting, approximate: true }

  const created = assistant.time?.created
  const streamedAt = assistant.time?.streamed
  const terminal =
    streamedAt !== undefined ||
    assistant.time?.completed !== undefined ||
    idle !== undefined ||
    assistant.error !== undefined ||
    !snapshot.running
  const toolRunning =
    assistant.content?.some(
      (part) =>
        part.type === "tool" &&
        (part.state?.status === "streaming" || part.state?.status === "running"),
    ) ?? false
  // The host materializes steered and queued input into the synced list before
  // delivery. A newer prompt only supersedes this request once it is terminal and
  // its turn has no live tool work; while it still streams or runs tools — steered
  // or not — it remains the measurement.
  if (snapshot.running && newerInput && terminal && !toolRunning)
    return { status: resting, approximate: true }
  let status: Status = !terminal ? "streaming" : toolRunning && snapshot.running ? "tools" : "done"
  if (idle?.outcome === "interrupted") status = "interrupted"
  else if (idle?.outcome === "failed" || assistant.error !== undefined) status = "failed"
  else if (!terminal && !(assistant.content ?? []).some((part) => part.text)) status = "waiting"
  if (!snapshot.connected) status = "disconnected"

  // `completed` includes tool settlement, so it never ends the measurement: the stream end does.
  // A disconnect or an aborted stream freezes rather than invents a duration.
  const end =
    streamedAt !== undefined ? streamedAt : terminal || !snapshot.connected ? undefined : now
  let duration: number | undefined
  if (
    end !== undefined &&
    created !== undefined &&
    Number.isFinite(created) &&
    Number.isFinite(end) &&
    created > 0 &&
    end > created
  )
    duration = (end - created) / 1000

  const tokens = assistant.tokens
  const counted =
    streamedAt !== undefined &&
    tokens !== undefined &&
    validCount(tokens.output) &&
    validCount(tokens.reasoning)
      ? { output: tokens.output, reasoning: tokens.reasoning }
      : undefined
  const output = counted?.output ?? textLength(assistant, "text") / 4
  const reasoning = counted?.reasoning ?? textLength(assistant, "reasoning") / 4
  const total = output + reasoning
  const rate =
    duration !== undefined && (total > 0 || counted !== undefined) ? total / duration : undefined
  if (
    duration === undefined &&
    status !== "waiting" &&
    status !== "disconnected" &&
    status !== "interrupted" &&
    status !== "failed"
  )
    status = "unavailable"
  return {
    status,
    approximate: counted === undefined,
    output,
    reasoning,
    total,
    ...(rate === undefined ? {} : { rate }),
    ...(duration === undefined ? {} : { duration }),
    ...(assistant.model ? { model: `${assistant.model.providerID}/${assistant.model.id}` } : {}),
  }
}
