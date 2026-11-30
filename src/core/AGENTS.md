# Project core

- `registry.ts: acquireCore` owns one canonical-project core; location copies acquire handles, not new schedulers or databases.
- Resolve host capabilities through the live hub. Do not retain a disposed location's context across reloads.
- Use `event-hub.ts: joinNativeEvents`; dispose subscriptions with their owner. `process-shared.ts: sharedInFlight` coordinates requests across location copies; remove completed entries.
