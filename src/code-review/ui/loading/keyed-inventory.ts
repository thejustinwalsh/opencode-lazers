import type { CodeReviewSide } from "../../contract.ts"
import { readWindow, type StreamsTransport } from "../../../streams/gui.ts"
import { codeReviewFilesRef } from "../../../streams/sources/code-review-ref.ts"
import type { FileRow } from "../model/files.ts"

export type ExactInventoryRow =
  | { status: "present"; row: FileRow }
  | { status: "absent"; row: FileRow }
  | { status: "unavailable"; reason: string }

/** Read one exact inventory key; a neighboring row cannot prove that this path is absent. */
export async function readExactInventoryRow(
  transport: StreamsTransport,
  input: {
    comparisonID: string
    side: CodeReviewSide
    path: string
    sessionID: string
  },
  signal: AbortSignal,
): Promise<ExactInventoryRow> {
  signal.throwIfAborted()
  const [row] = await readWindow(transport, codeReviewFilesRef, {
    filter: {
      comparisonID: input.comparisonID,
      side: input.side,
      scope: { kind: "session", sessionID: input.sessionID },
    },
    order: "path",
    window: 1,
    anchor: {
      key: [input.comparisonID, input.side, input.path],
      place: "start",
    },
  })
  signal.throwIfAborted()
  if (!row) return { status: "unavailable", reason: "The pinned inventory returned no row." }
  if (
    row.comparison_id !== input.comparisonID ||
    row.side !== input.side ||
    row.path !== input.path
  )
    return { status: "unavailable", reason: "The pinned inventory returned a different key." }

  if (row.kind === "absent" && row.object_id === null)
    return { status: "absent", row: row as FileRow }
  if (row.kind !== "absent" && typeof row.object_id === "string")
    return { status: "present", row: row as FileRow }
  return { status: "unavailable", reason: "The pinned inventory row has an invalid absence state." }
}
