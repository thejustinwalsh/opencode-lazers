# Automata

- Start at `engine.ts` (`decideRun`, `halt`) and `host.ts`; storage is `store.ts`, design is `design/automata.md`.
- `host.ts:stoppedSessionOwned` uses recorded `stopped_sessions` and current native input/tool bindings. Ancestry alone does not authorize Stop; `ownership.ts` excludes other controllers and their descendants.
- Work is done when its result left the job ledger and a turn took it. Read the ledger before the inbox; wake a held result by repeating the run's message id.
- Control passes by producer (`producerOf`) and stop inputs, never by synthetic type or time. Only a terminal execution event releases a claim; `stopped-turns.ts` ends what OpenCode resumes.
- `native.test.ts` runs the pinned host; extend it for lifecycle changes.
