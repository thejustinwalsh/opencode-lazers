import { readFrame } from "../../../../src/streams/frame.ts"
import { base64ToBytes, type StreamsTransport } from "../../../../src/streams/gui.ts"
import { streamColumns, type SourceRef } from "../../../../src/streams/source.ts"
import type { Columns } from "../../../../src/streams/frame.ts"
import type { StreamAnchorInput, StreamFrame } from "../../../../src/streams/contract.ts"

export type StreamPage = {
  rows: Array<Record<string, unknown>>
  hasMore: boolean
}

/** One retained host stream; each `next` advances exactly one bounded database window. */
export class PagedStreamReader<F, C extends Columns> {
  private readonly stream = `review-${crypto.randomUUID()}`
  private readonly columns: C
  private opened = false
  private requested = false
  private closed = false
  private previousCount = 0
  private anchor: StreamAnchorInput | undefined
  /** The open in flight; close cancels it, then reconciles any late server allocation. */
  private opening: Promise<unknown> | undefined

  constructor(
    private readonly transport: StreamsTransport,
    private readonly source: SourceRef<F, C>,
    private readonly filter: F,
    private readonly order: string,
    private readonly pageSize: number,
    private readonly signal: AbortSignal,
    private readonly rowKeyColumn?: keyof C & string,
  ) {
    this.columns = streamColumns(source, pageSize) as C
  }

  async next(): Promise<StreamPage> {
    if (this.closed) return { rows: [], hasMore: false }
    this.signal.throwIfAborted()
    const frame = this.opened ? await this.slide() : await this.open()
    this.signal.throwIfAborted()
    if (this.closed) return { rows: [], hasMore: false }
    const bytes = base64ToBytes(frame.data)
    const decoded = readFrame(bytes.buffer, bytes.byteOffset, this.columns)
    this.previousCount = decoded.header.count
    const first =
      this.previousCount && this.rowKeyColumn
        ? (decoded.row(0) as Record<string, unknown>)[this.rowKeyColumn]
        : undefined
    this.anchor = typeof first === "string" ? { key: [first], place: "start" } : frame.anchor
    return {
      rows: Array.from({ length: decoded.header.count }, (_, index) => {
        const row = decoded.row(index) as Record<string, unknown>
        return Object.fromEntries(Object.keys(this.columns).map((name) => [name, row[name]]))
      }),
      hasMore:
        (decoded.header.after === "more" ||
          (typeof decoded.header.after === "number" && decoded.header.after > 0)) &&
        decoded.header.count > 0,
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const opening = this.opening
    // The RPC transport aborts this stream's in-flight calls on close. Waiting first deadlocks
    // disposal when the open needs that cancellation to finish.
    if (this.requested) await this.transport.close(this.stream).catch(() => {})
    if (opening) {
      await opening.catch(() => {})
      await this.transport.close(this.stream).catch(() => {})
    }
    this.opened = false
    this.anchor = undefined
  }

  private async open(anchor?: StreamAnchorInput): Promise<StreamFrame> {
    this.requested = true
    const opening = this.transport.open({
      stream: this.stream,
      source: this.source.name,
      filter: this.filter,
      order: this.order,
      window: this.pageSize,
      ...(anchor ? { anchor } : {}),
    })
    this.opening = opening
    try {
      const frame = await opening
      this.opened = true
      return frame
    } finally {
      if (this.opening === opening) this.opening = undefined
    }
  }

  /** Advance one window; a stream whose lease lapsed reopens at its last window first. */
  private async slide(): Promise<StreamFrame> {
    try {
      // A live head can advance before the next page is requested. Slide from the page
      // the reader actually received, even if a new row has since taken its place.
      if (this.rowKeyColumn && this.anchor) await this.transport.seek(this.stream, this.anchor)
      return await this.transport.slide(this.stream, this.previousCount)
    } catch (error) {
      if (!isUnknownStream(error) || !this.anchor || this.closed) throw error
      await this.open(this.anchor)
      this.signal.throwIfAborted()
      return this.transport.slide(this.stream, this.previousCount)
    }
  }
}

function isUnknownStream(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    (error as { type: unknown }).type === "unknown_stream"
  )
}
