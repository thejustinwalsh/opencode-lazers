# Settings project setup summary contract

This is the implemented producer contract for the reserved Settings consumer. The summary is a
selected-project stream, separate from profile editing and the detailed verification streams.

## Exported type and stream

`ProjectSetupSummarySchema`, `ProjectSetupSummary`, and `ProjectSetupProofCounts` are exported from
[`src/projects/contract.ts`](../../src/projects/contract.ts). The row returned by the actual stream
has this shape:

```ts
type ProjectSetupSummary = {
  key: string
  code: string
  name: string
  checkouts: string[]
  state: "no-profile" | "active" | "invalid-unreadable"
  revision: number | null
  proofDate: number | null
  proofCounts: {
    total: number
    proven: number
    failed: number
    notRun: number
  }
}
```

Use `projectsRefs.setup` from
[`src/streams/sources/projects-ref.ts`](../../src/streams/sources/projects-ref.ts), with source
name `projects.setup`, filter `{ key: selectedProject.key }`, order `"key"`, and window `1`. Its
public columns are `key`, `code`, `name`, `checkouts`, `state`, `revision`, `proofDate`, and
`proofCounts`. `key` is the stable registered project key; `checkouts` identifies its registered
paths. The source returns zero rows for an unregistered key, not a fabricated no-profile row.

`state` reports the active profile document's readability, not command health. `proofCounts` and
`proofDate` describe only the stored proof set for the active revision (or the unreadable active
row); the date is the latest `ranAt` in epoch milliseconds. A failed proof remains historical
warning evidence while `state` is `"active"`. It does not report current task-verification health.
No active revision returns `"no-profile"`, a null revision/date, and zero counts. A malformed or
schema-invalid active payload returns `"invalid-unreadable"` and preserves its revision and proof
evidence.

Positive selected-project call, exercised through the registered `lazers.streams` handler and a real
reader pool in [`test/projects-settings/setup-summary.test.ts`](../../test/projects-settings/setup-summary.test.ts):

```ts
const setup = createStream(transport, projectsRefs.setup, () => ({
  filter: { key: selectedProject.key },
  order: "key",
  window: 1,
}))
```

The returned frame has one compact row for a registered project. It contains no profile payload,
proof output tails, or revision history.

## Errors and on-demand detail

A successful row with `state: "no-profile"` is different from a stream failure. A missing/unreadable
transport or source yields the registered `lazers.streams` error `stream_failed`; an unknown stream ID
on later operations yields `unknown_stream`. The GUI `createStream` keeps transport failures in
`GuiStream.error()` and `loaded()` state. Do not convert either failure or a zero-row response into
`"no-profile"`.

The compact summary does not replace detail reads:

- `projectsRefs.revisions`, source `projects.revisions`, filter `{ key, state: "active" }`, window
  `1` returns the full active profile document and map preview.
- `projectsRefs.proofs`, source `projects.proofs`, filter `{ revisionID }` returns commands,
  outcomes, timestamps, reasons and output tails.
- Superseded revision metadata remains available from `projects.revisions` with state
  `"superseded"`.

`Projects.saveProfile` still proves and activates immediately. Setup remains optional, no-profile
execution is unchanged, and failed fix/install commands remain ineligible for unattended use.
