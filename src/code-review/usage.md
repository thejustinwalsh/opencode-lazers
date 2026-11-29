# Code review consumer API

`CodeReview` (`lazers.codeReview`) selects durable task comparisons and reads pinned source.
`codeReview.files` is a keyset stream over one side's complete inventory; omit `changedOnly` to
include unchanged source, configuration and ignore files. The server supplies the project path
after checking the named session's read permission.

```ts
import { CodeReview, CodeReviewSourceIdentitySchema } from "./contract.ts"
import { Streams } from "../streams/contract.ts"
import { rpcStreamsTransport, readWindow } from "../streams/gui.ts"
import type { StreamsRpc } from "../streams/gui.ts"
import { codeReviewFilesRef } from "../streams/sources/code-review-ref.ts"

const location = { location: { directory: projectDirectory } }
const review = client.rpc(CodeReview)
const comparison = await review.resolve(
  { sessionID, taskID, mode: "task" },
  { ...location, signal },
)

const streams = rpcStreamsTransport(
  () => client.rpc(Streams) as unknown as StreamsRpc,
  signal,
  location,
)
const files = await readWindow(streams, codeReviewFilesRef, {
  filter: {
    comparisonID: comparison.identity.comparisonID,
    side: "head",
    scope: { kind: "session", sessionID },
  },
  order: "path",
  window: 100,
})
const file = files[0]
```

Each file row carries its side, relative path, content object identity, metadata, changed status,
hunks and plan task attribution. Use that exact tuple to read a source window; never resolve a Git
revision or workspace path in the UI:

```ts
if (!file || typeof file.path !== "string" || typeof file.object_id !== "string")
  throw new Error("The selected side has no source at this path")
const identity = comparison.identity
const source = CodeReviewSourceIdentitySchema.parse({
  version: identity.version,
  projectID: identity.projectID,
  taskID: identity.taskID,
  planID: identity.planID,
  attemptID: identity.attemptID,
  comparisonID: identity.comparisonID,
  mode: identity.mode,
  side: "head",
  path: file.path,
  revision: file.object_id,
})
const shape = await review.shape({ sessionID, source }, { ...location, signal })
if (shape.kind !== "text" || shape.lineCount === null || shape.lineCount === 0)
  throw new Error("The selected file has no readable source lines")
const window = await review.source(
  { sessionID, source, startLine: 1, endLine: Math.min(shape.lineCount, 80) },
  { ...location, signal },
)
```

Structural analysis reads both selected sides from that immutable comparison. It returns the engine's
alignment, token ranges and comments together with the exact source identities; `previousPath` is
the base-side path for a rename. A missing side is represented by `null`, while an existing empty
file is read as `""`:

```ts
const structural = await review.structural(
  {
    sessionID,
    comparisonID: identity.comparisonID,
    path: file.path,
  },
  { ...location, signal },
)
if (structural.status === "ready") {
  const { diff, baseSource, headSource, sourceID } = structural
  // Apply only while comparisonID/sourceID still match the selected file.
}
```

For a moved path, pass the old path explicitly as `previousPath`; the returned `baseSource.path`
remains the actual base-side path:

```ts
const moved = await review.structural(
  { sessionID, comparisonID: identity.comparisonID, path: newPath, previousPath: oldPath },
  { ...location, signal },
)
```

## Symbols and changed sections

`symbols` indexes one exact pinned `CodeReviewSourceIdentity`; `sections` derives changed
declarations and outside-symbol changes from the server's pinned structural pair. Neither call
accepts source text or reads a mutable checkout. Both results carry versioned identities and
bounded pages whose cursors are valid only for that exact result:

```ts
const symbols = await review.symbols({ sessionID, source, limit: 50 }, { ...location, signal })
const sections = await review.sections(
  { sessionID, comparisonID: identity.comparisonID, path: file.path, limit: 50 },
  { ...location, signal },
)
```

`symbols.state` distinguishes `parsed`, `syntax-error`, `no-grammar`, and `unavailable`.
`sections.state` is `ready` only when both pinned sides parse and the structural engine is
Difftastic; otherwise `fallback` leaves the file readable without invented symbol changes.
Pages retain sanitized declaration facts, exact-text hashes, and UTF-16 source ranges after worker
workspace cleanup.

Call `markReviewed` only for an explicit user review action. It is idempotent, does not alter task
workflow, and pins the selected comparison so an older artifact remains addressable after an attempt
advances:

```ts
const baseline = await review.markReviewed(
  { sessionID, comparisonID: identity.comparisonID, requestID },
  { ...location, signal },
)
const since = await review.resolve(
  { sessionID, taskID, mode: "since", baseComparisonID: baseline.comparisonID, headAttemptID },
  { ...location, signal },
)
const reviewed = await review.reviewed({ sessionID, taskID, limit: 50 }, { ...location, signal })
```

For `attempt`, provide `attemptID`; for `since`, provide `baseAttemptID` and `headAttemptID`; for
`plan`, provide `planID`. `live` accepts an optional `attemptID` and returns `base`, `head`,
`staged`, `unstaged` and `untracked` sides with an immutable `snapshotID`. A Live result records
whether edits came from an assigned or shared workspace. A source read is pinned to the selected
comparison even after its worker workspace is removed. `history` is keyset-paged with its
`nextCursor`; source windows are limited to 500 lines.

## Progressing plan and pull-request scope

`plan` reads the complete selected local target-branch range from its evidenced base to the current
head in the saved plan home. It does not substitute the plan artifact or combine worker artifacts
and does not claim that a local head has been published to a remote PR. Changes labels that range
as local and reads branch/PR navigation from the registered `CodeReviewIntegrations` target
association. A PR URL is metadata; it is not a remote-head observation. Refreshing the range
re-reads the current selection without rewriting previously pinned comparison or source links.

Since review keeps a reviewed comparison as its base. Its head may be another reviewed snapshot or
an exact, proven landed comparison on the same target progression; an unreviewed worker attempt is
not treated as landed. The comparison-pair form names both pinned comparison IDs:

```ts
const since = await review.resolve(
  {
    sessionID,
    taskID,
    mode: "since",
    baseComparisonID: reviewedBaseline.comparisonID,
    headComparisonID: landedComparison.identity.comparisonID,
  },
  { ...location, signal },
)
```

The attempt-pair `since` form remains supported. `CodeReviewDiscussions` and
`CodeReviewIntegrations` publish RPC schemas for their independent stores; the plugin registers
both handlers alongside this comparison API. Discussion anchors are created from a validated source
identity and server-derived excerpt. Their original source, coordinates and comments remain pinned
when a later comparison relocates unchanged content; moved locations never replace the stored
anchor.

Use the discussion streams for bounded thread and comment history, then call the RPC for mutations:

```ts
import { CodeReviewDiscussions } from "./discussions/contract.ts"
import {
  codeReviewCommentsRef,
  codeReviewThreadsRef,
} from "../streams/sources/code-review-discussions-ref.ts"

const discussions = client.rpc(CodeReviewDiscussions)
const threads = await readWindow(streams, codeReviewThreadsRef, {
  filter: { scope: { kind: "session", sessionID }, taskID },
  order: "newest",
  window: 50,
})
const thread = threads[0]
if (thread) {
  const comments = await readWindow(streams, codeReviewCommentsRef, {
    filter: { scope: { kind: "session", sessionID }, threadID: thread.thread_id },
    order: "created",
    window: 50,
  })
  // The server validates the pinned source and derives the excerpt; callers submit no quote.
}
```

`createThread` and `appendComment` are request-idempotent. `setThreadState` uses an expected
revision; correction linking only points to an existing same-goal relation. `prepareDraft` returns a
typed current-Architect destination or unavailability plus a source quote and issued task-route
reference; it never creates a session or sends a prompt. `lz-read-review` exposes the same redacted
anchor, comments, task context and only actual matching integration comparisons. Discussion state
does not gate task dispatch, acceptance or integration. Discussion references carry a validated
relative task-route `href`; integration records keep the target's base branch separate from the
worker's source branch and expose shared-batch membership explicitly.
