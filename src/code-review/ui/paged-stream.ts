import { readFrame } from "../../streams/frame.ts"
import { base64ToBytes, type StreamsTransport } from "../../streams/gui.ts"
import { streamColumns, type SourceRef } from "../../streams/source.ts"
import type { Columns } from "../../streams/frame.ts"

export type StreamPage = {
  rows: Array<Record<string, unknown>>
  hasMore: boolean
}

/** One retained host stream; each `next` advances exactly one bounded database window. */
export class PagedStreamReader<F, C extends Columns> {
  private readonly stream = `review-${crypto.randomUUID()}`
  private readonly columns: C
  private opened = false
  private closed = false
  private previousCount = 0

  constructor(
    private readonly transport: StreamsTransport,
    private readonly source: SourceRef<F, C>,
    private readonly filter: F,
    private readonly order: string,
    private readonly pageSize: number,
    private readonly signal: AbortSignal,
  ) {
    this.columns = streamColumns(source, pageSize) as C
  }

  async next(): Promise<StreamPage> {
    if (this.closed) return { rows: [], hasMore: false }
    this.signal.throwIfAborted()
    const frame = this.opened
      ? await this.transport.slide(this.stream, this.previousCount)
      : await this.transport.open({
          stream: this.stream,
          source: this.source.name,
          filter: this.filter,
          order: this.order,
          window: this.pageSize,
        })
    this.opened = true
    this.signal.throwIfAborted()
    const bytes = base64ToBytes(frame.data)
    const decoded = readFrame(bytes.buffer, bytes.byteOffset, this.columns)
    this.previousCount = decoded.header.count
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
    if (this.opened) await this.transport.close(this.stream).catch(() => {})
  }
}
