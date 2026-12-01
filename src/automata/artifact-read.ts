import { createEffect, on, onCleanup } from "solid-js"
import { readWindow } from "../streams/gui.ts"
import { automataRefs } from "../streams/sources/automata-ref.ts"
import { bytesOfHex } from "./content.ts"
import type { Connection } from "./panel-shared.tsx"

/** Read the selected revision in bounded pages, abandoning obsolete selections. */
export function artifactReader(input: {
  connection(): Connection
  artifactID(): string
  ownerID(): string
  revision(): number
  media(): string
}) {
  let disposed = false
  let version = 0
  createEffect(
    on(
      [
        input.connection,
        input.artifactID,
        input.ownerID,
        input.revision,
        () => input.connection().active?.(),
      ],
      () => version++,
      {
        defer: true,
      },
    ),
  )
  onCleanup(() => {
    disposed = true
    version++
  })
  return async () => {
    const connection = input.connection()
    const id = input.artifactID()
    const owner = input.ownerID()
    const revision = input.revision()
    const type = input.media()
    const started = version
    const current = () =>
      !disposed &&
      started === version &&
      input.connection() === connection &&
      connection.active?.() !== false &&
      input.artifactID() === id &&
      input.ownerID() === owner &&
      input.revision() === revision
    if (!current()) return undefined
    const revisions = await readWindow(connection.transport, automataRefs.revisions, {
      filter: { sessionID: connection.session, artifactID: id, revision },
      order: "newest",
      window: 1,
    })
    if (!current()) return undefined
    if (!revisions.some((row) => Number(row.revision) === revision))
      throw new Error("That artifact revision is gone.")
    const parts: Blob[] = []
    for (;;) {
      if (!current()) return undefined
      const rows = await readWindow(connection.transport, automataRefs.content, {
        filter: { sessionID: connection.session, artifactID: id, revision, from: parts.length },
        order: "content",
        window: 4,
      })
      if (!current()) return undefined
      for (const piece of rows) parts.push(new Blob([bytesOfHex(String(piece.hex ?? ""))]))
      if (rows.length < 4) return new Blob(parts, { type })
    }
  }
}
