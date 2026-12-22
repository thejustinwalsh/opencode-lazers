# Tasks

- `instructions.ts` renders current execution scope from `../runner/scope-narrowing/model.ts`; immutable task specifications remain history.
- `schedule/status.ts: effectiveStatus` supplies dispatch reasons. Do not invent panel-only workflow states or readiness rules.
- `desktop/rune/tasks.js` owns task queries and selection. Keep the selected task stable while paging in `desktop/rune/tasks-list.js`.
