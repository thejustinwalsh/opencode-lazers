# Completed planning reply recovery

## Failure

`trailingAssistants()` stopped at any non-assistant message. Native OpenCode
appends an `idle` message after a completed execution. `planningHost.reply()`
therefore returned `undefined` even when the preceding assistant contained the
final review. `PlanningReviews.finish()` recorded `no reply` and spent a retry.

The regular Desktop 0.3.0 planning review exposed this: native comprehension and
readiness sessions completed successfully and retained JSON replies, but the
planning records reported failure. This was a driver intervention to repair the
reader, not autonomous recovery or a model failure.

## Correction

Skip only the closing idle marker at the conversation tail. Read assistant steps
by cursor until the input or previous execution boundary. Do not skip earlier
idle markers: an empty new execution must not borrow an older reply or its usage.
No production records, review results or worker resources are rewritten.

## Verification

- Three new regressions failed on the previous implementation: an idle-only
  first cursor page, execution boundaries, and `planningHost.reply()` text/usage.
- The repaired reader, host adapter and planning review suites passed 34 tests
  with 91 assertions across three files.
- `bun run verify` passed with zero errors and 118 existing warnings.
- `bun run build:server` passed.
- Calling the repaired `planningHost.reply()` against the original completed
  native sessions returned parseable comprehension and readiness reports. This
  performed reads only and made no new model request.

Original failed records remain as history; loading the correction does not
retroactively change them. Load the corrected server before further review
execution and reuse retained replies when resolving the current findings. A
different completed reply also contains an unsupported root `reason` field;
that parsing result is separate from the missing-reply defect.
