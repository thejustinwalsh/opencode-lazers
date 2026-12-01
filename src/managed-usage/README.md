# Managed session overhead

Managed usage reports are read-only views of previously stored privacy-safe
native session facts. The report uses cached market prices; it does not launch
work or make inference requests.

## Enrollment is unavailable

Enrollment and reassociation currently fail closed after caller authorization.
The pinned OpenCode API exposes sequenced event delivery, but it does not provide
a contract proving that a generation began after an enrollment request. Event
receipt order, timestamps, and session history cannot establish that boundary.
The tool therefore returns unavailable without writing an association. The
plugin also does not subscribe to live usage events, so a legacy enrollment
cannot activate new capture. Existing stored facts and attribution are not
rewritten.

The upstream API contract needed to resume enrollment is an atomic durable
generation-start boundary (or equivalent barrier) that distinguishes the
generation already in flight from generations begun after enrollment. Once
that contract is available, enrollment can freeze a task, plan, or unallocated
association without relabeling earlier work.

## Coverage and valuation

Current native capture coverage is reported as unavailable. Historical stored
facts, attribution boundaries, capture gaps, and cached-price valuations remain
available to authorized reads. Per-generation facts retain their original
observed, partial, missing, or unavailable status; absent token categories and
unavailable quotes are unknown rather than zero. Reports never trigger a price
lookup or inference request.

## Creation-owned ordinary operations

`owned-operation.ts` is a read-only qualification of an existing owner's fixed
creation/input receipt. It does not enroll or reassociate a live session.
Gambits supplies its saved run binding; worker accounting supplies the completed
runner session-creation effect. Exactly one matching native input, settled
ownership, unchanged exact route and complete transcript metadata are required.

All five per-call categories must reconcile to the terminal native cumulative
categories. The cumulative values are a coverage cross-check, never a second
charge or a substitute for missing call usage. Shared inputs, compaction,
provider error/retry histories, unknown child/tool work, missing categories or
unreconciled auxiliary usage remain unresolved. Code Mode uses the pinned native
`state.metadata.toolCalls` identifiers/statuses, not guesses from program text.
The module neither subscribes to a new stream nor alters historical enrollment.

Native completion reports are another qualified source, not free overhead.
Saved child bindings and `metadata.source=subagent/childID` must account for the
parent's entire input history; all report-generation routes/categories/spans
remain exact. A missing child report, ordinary input, unrelated child or pending
work keeps the whole parent unresolved. No live-session boundary or fractional
shared-parent attribution is inferred.
