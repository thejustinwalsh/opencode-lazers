# Automata Stop ownership correction

`AutomataEngine.stop` records the current non-foreign session family in `automata_runs.stopped_sessions`. `host.stoppedSessionOwned` supplies one ownership decision to the context hook and `AutomataEngine.halt`.

A child belongs to Stop when it appears in that family or a native subagent tool binds it under the run input. Ancestry alone does not confer control. A distinct later human input remains free, including in a previously owned child. Native child/job/result IDs carry this decision through cancellation and settlement. A later root input retains its own restart claim.

For an untaken root claim, move-in-place waits for active foreign child work because OpenCode propagates that move to children. Historical idle children do not prevent release. This reuses the existing Stop transition and storage row; it adds no workflow state, registry or acceptance gate.

## Checks

- Pinned OpenCode 2.4.2 native tests: **22 pass**. Four new cases preserve direct and command-created helpers after cancellation and during Stop. Each helper reaches the scripted model and completes through an engine tick.
- Host, engine, hook and store tests: **110 pass**. Controls cover a recorded child with later human work, positive tool binding, child-job identity despite timestamp order, foreign-child activity and later root restart claims.
- `bun run verify`: exit 0; 122 existing warnings, no errors. All 1,800 TypeScript files pass.
- Native fixture subprocesses settled. No live database, GUI or provider configuration changed during these checks.

The later-root restart-claim correction has focused unit coverage, without a separate native crash reproduction. Native subagent progress identifies the child session, not the sender of every subsequent child input; the implementation preserves distinct later inputs rather than inventing sender proof.

## Current-input follow-up

The independent closure review closed the manual/command-child defect but reproduced a regression: a second prompt assigned to the same child before Stop was misclassified as human work. Its result could then falsely transfer root control, allowing cancellation with owned work still active.

`host.stopInputs` now captures each family session's current/queued IDs through `retainedNativeInputID`. The existing `stopped_sessions` JSON stores these bindings. `host.inputs` retains already-taken root result notices; `stoppedSessionOwned` checks captured IDs before reclassifying provenance. No additional table, column or state was needed.

Final checks: **25 native tests pass; 112 focused tests pass; `bun run verify` exits 0** (122 existing warnings). New native cases stop both the child's second assignment and the root consuming its result, clear the claim, and permit later human work on that child. No owned test processes remain. These results supersede the earlier 22/110 selection above.
