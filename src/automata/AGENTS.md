# Automata

- Start at `engine.ts`; `store.ts` persists runs.
- `host.ts: stopInputs` records current/queued input IDs. `stoppedSessionOwned` resolves Stop scope; `ownership.ts` excludes other controllers. Parentage alone grants no control.
- `observe` reads jobs before the inbox. Completion includes result consumption and its consuming turn. Wake only `run.message_id`.
- `producerOf` classifies input ownership. `stopped-turns.ts` enforces recorded Stop during native restart.
- `native.test.ts` exercises pinned OpenCode behavior. Extend it for lifecycle changes.
