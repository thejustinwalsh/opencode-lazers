import type { HostMessageClient } from "../core/host-messages.ts"
import { hostPage } from "../core/host-page.ts"
import type { NativeInboxClient } from "../runner/native.ts"
import { isNativeInput, retainedNativeInputID } from "../runner/native-input.ts"

export async function hasNativePrompt(
  messages: HostMessageClient,
  sessionID: string,
  messageID: string,
) {
  let cursor: string | undefined
  const seen = new Set<string>()
  for (;;) {
    const page = await messages.message.list({
      sessionID,
      limit: 50,
      ...hostPage("desc", cursor),
    })
    if (page.data.some((message) => String(message.id) === messageID)) return true
    const next = page.cursor.next
    if (!next) return false
    if (seen.has(next)) throw new Error("Native message cursor did not advance")
    seen.add(next)
    cursor = next
  }
}

/** Facts about the recorded Builder input, not an inference from session timestamps. */
export type GambitInputState = "missing" | "pending" | "active" | "settled" | "superseded"

export async function gambitInputState(
  client: NativeInboxClient,
  sessionID: string,
  messageID: string,
  hasPrompt: () => Promise<boolean>,
): Promise<GambitInputState> {
  // Read the result ledger before the inbox: delivery can move a job into an input.
  const jobs = await client.experimental.job.list({ sessionID })
  const pending = await client.session.inbox.list({ sessionID })
  if (pending.some((entry) => entry.id === messageID)) return "pending"
  const current = await retainedNativeInputID(
    client,
    sessionID,
    (message) =>
      isNativeInput(message) &&
      (message as { metadata?: { notice?: unknown } }).metadata?.notice !== "restart",
  )
  if (current !== messageID) return (await hasPrompt()) ? "superseded" : "missing"
  const active = await client.session.active()
  const session = await client.session.get({ sessionID })
  const busy = session.time.busy
  const idle = session.time.idle
  if (
    jobs.length ||
    pending.length ||
    Object.hasOwn(active, sessionID) ||
    (busy !== undefined && (session.outcome === undefined || idle === undefined || idle < busy))
  )
    return "active"
  return "settled"
}
