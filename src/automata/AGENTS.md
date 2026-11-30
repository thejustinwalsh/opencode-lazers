# Automata

- Start at `engine.ts` (`decideRun`, `halt`) and `host.ts`; storage is `store.ts`, design is `design/automata.md`.
- A run owns its session and native descendants, except sessions `ownership.ts` finds in another authority's table, with everything below them. A new table that creates sessions joins it.
- Work is done when its result left the job ledger and a turn took it. Read the ledger before the inbox; wake a held result by repeating the run's message id.
- Control passes by producer (`producerOf`) and stop inputs, never by synthetic type or time. Only a terminal execution event releases a claim; `stopped-turns.ts` ends what OpenCode resumes.
- `native.test.ts` runs the pinned host; extend it for lifecycle changes.
