# Runner

- `plan-step.ts: PlanStep` drives work; `lifecycle-machines.ts` defines transitions; `store.ts` persists them. `scheduler-coordinator.ts` owns wakeups and reconciliation.
- `native-input.ts: retainedNativeInputID` resolves input by host cursor order, across compaction. Use exact attempt/session bindings, not ancestry, timestamp order or checkout HEAD.
- `priority.ts` orders eligible work; capacity counts active execution. Preserve artifacts while Architect reviews, integrates or repairs them.
- `plan-workspace/`, `integration-review/` and `cleanup/` own their respective boundaries; use their APIs.
