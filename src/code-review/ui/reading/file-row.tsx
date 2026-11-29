import type { ReviewFile } from "../model/files.ts"
import { splitPath } from "../model/files.ts"
import type { FileView, ReviewSession } from "../session.ts"
import { readingImportance } from "./importance.ts"

const STATUS: Record<ReviewFile["status"], { glyph: string; word: string }> = {
  added: { glyph: "+", word: "Added" },
  deleted: { glyph: "−", word: "Deleted" },
  modified: { glyph: "•", word: "Modified" },
  conflicted: { glyph: "!", word: "Conflicted" },
  unavailable: { glyph: "?", word: "Unavailable" },
  unchanged: { glyph: "", word: "Unchanged" },
}

function Counts(props: { view: FileView }) {
  if (props.view.phase !== "ready") return null
  return (
    <span class="lz-review-counts">
      {props.view.added > 0 && <span class="lz-review-added">+{props.view.added}</span>}
      {props.view.removed > 0 && <span class="lz-review-removed">−{props.view.removed}</span>}
    </span>
  )
}

export function ReadingFileRow(props: {
  file: ReviewFile
  session: ReviewSession
  onPick(path: string): void
}) {
  const { file } = props
  const importance = readingImportance(file)
  const status = STATUS[file.status]
  const path = splitPath(file.path)
  return (
    <button
      type="button"
      class="lz-review-file-row"
      title={`${file.path} — ${importance.rationale}`}
      aria-label={`${status.word}: ${file.path}. ${importance.rationale}`}
      data-reading-importance={importance.label}
      onClick={() => props.onPick(file.path)}
    >
      <span class="lz-review-status" data-status={file.status} aria-hidden="true">
        {status.glyph}
      </span>
      <span class="lz-review-file-name">{path.name}</span>
      <span class="lz-review-file-folder">{path.folder}</span>
      <span class="lz-review-rationale">{importance.label}</span>
      <Counts view={props.session.view(file.path)} />
    </button>
  )
}
