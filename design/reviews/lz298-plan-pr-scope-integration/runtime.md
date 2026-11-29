# LZ-298 native integration and cleanup

Architect merged the reviewed candidate into `main` at `c072612227dad2a80e10a7e69cef5f71a766a561`.
That merge retains original Implementor artifact `a20ebaf152ddebaa087e24df663363b4ae3ac596`,
accepted combined candidate `117b24588db8c73361d74696a4d4978d71a8e6a1`, and Auditor fixes
`83313a162`. The Auditor report records 497 passing behavior tests, verify, both builds,
the mutation check and remaining consumer gaps.

The original Architect was archived before its integration-record calls. Those calls
were refused. Current durable owner `ses_5bceb4d70b244e9da90fe621f98e2d22` inspected the
retained review and used `lz-plan-command` to record task integration (version 12) and
whole-plan integration (version 13). No driver SQL repair or direct integration command
was needed. Old-parent wakeup and rejected calls are coordination overhead, not proof
that work was lost. Required integration-review lifecycle LZ-305 remains separate work.

## Cleanup observations

At Unix milliseconds `1795946194957`, two removal effects were complete; a third was
uncertain with `Native worktree location retirement is unavailable`. All three recorded
directories were already absent. At `1795946372622`, the normal retry path had reached
`integrated`, reason null. Subsequent readback found all three removal effects complete
and their paths absent:

- `1e38e245-c0fb-438f-a6b9-56e4dd6adb62`.
- `74007b9f-9561-4dc9-b38f-54e6aac5194d`.
- `9a995dc5-5768-49ae-8fcc-22f96864adf5`.

These are under the project's native `.worktrees` root. The separately named
`lz298-integration-review` checkout is not covered by those three receipts.

The driver also reproduced a missing native-adapter recovery case:
`retireWorktreeLocation()` returned `unavailable` when location eviction completed but
its response was lost. Its catch path now rereads the native location inventory. An
absent location returns `not-loaded`; an unchanged or unreadable inventory still returns
`unavailable`. Active-session and current-workspace refusals remain intact. No cleanup
absence or ownership check was removed and no workflow state was added.

The new lost-response regression fails against the previous adapter. The corrected native
and runtime-cleanup suites pass 78 tests / 776 assertions; `bun run verify` passes.
This reproduces a recovery hole consistent with the live symptom, not the exact original
exception: the old adapter discarded that exception. The live plan converged before this
correction was activated, so its success belongs to the existing retry path.

## Remaining qualification

Regular Desktop's host request queue is still stalled; these observations do not establish
the five Desktop cases in the Auditor report. The driver rebuilt the integrated GUI and
server. No window reload was performed. The full report and remaining first-landing target
metadata / automatic landed-head discovery requirements were delivered to the current
Architect, which linked them into the existing 0.3.0 plans at `9681e8252`.
