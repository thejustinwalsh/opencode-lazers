# Tasks

- `instructions.ts` renders current execution scope from `../runner/scope-narrowing/model.ts`; immutable task specifications remain history.
- `schedule/status.ts: effectiveStatus` supplies dispatch reasons. Do not invent panel-only workflow states or readiness rules.
- `virtual-rows.ts` and `panel-streams.ts` own list windows and anchors; dependency expansion must preserve the visible row when windows change.
