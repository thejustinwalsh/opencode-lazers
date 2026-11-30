# Worker recovery

- `detector.ts` evaluates recorded progress; `brief.ts: readRecoveryBrief` carries failures, steering history and remaining work to Architect.
- Use current owner and exact worker/attempt binding. Steering and takeover preserve useful changes and failure history; handoff submission does not complete a task.
- Architect investigates and acts; unresolved material plan/outcome choices become a native human question, not a silent next-action report.
