# Runner

- `plan-step.ts: PlanStep` drives work; `lifecycle-machines.ts` defines transitions; `store.ts` persists them. `scheduler-coordinator.ts` owns wakeups and reconciliation.
- `native-input.ts: retainedNativeInputID` resolves input by host cursor order, across compaction. `host.ts: workerHasBackgroundWork` includes undelivered native results.
- `priority.ts` orders work; capacity counts active execution. `plan-machine.ts: PlanWait` is current recovery context, not display text.
- `plan-workspace/`, `integration-review/` and `cleanup/` own their respective boundaries; use their APIs.
