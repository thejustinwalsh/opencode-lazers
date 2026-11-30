# Native tracking

- `native.ts` captures native activity; runner attribution must not filter out other agent roles.
- Keep automatic tool facts and worker commentary as separate records, displayed chronologically. Record Unix timestamps and tool failure details at ingestion.
- `session-owners.ts` resolves ownership; `native-call-display.ts` projects the ledger. Redact credentials before database writes, not only during display.

- `command-outcome.ts` records redacted command text and exit facts. `command-programs.ts` extracts declared program names; they are not an OS process trace. Native shell events supply the actual interpreter.
