# Operator check

The registered Auditor `ses_dda90330cffeQixsrqIvMzZ6ts` completed this review
on `anthropic/claude-opus-5-5`. Its final native execution is inactive. The
[report](review.md) distinguishes reproduced defects, source-derived risks and
coverage gaps. It does not establish that every product module is correct.

I reran `probe-native-slot-leak.probe.ts` against `642384d7c`, using a temporary
test file under the ignored driver directory. The probe created its own temporary
database and removed it afterward. It changed no live workflow records.

Observed results:

- After simulated process restart: `active: 1`, with no child session bound.
- The second request did not receive admission within the probe's observation window.
- One probe passed, with four assertions. Those assertions reproduce the defect;
  they do not assert the corrected contract.

`releaseDeadNativeOwners()` selects only queued native rows;
`activeCount()` counts admitted native rows. P0-1 therefore reproduces independently.
Its regression must expect release after restart and preserve scheduler-owned accounting.

The native Architect read the report and requested the second pass. Existing
LZ-299 owns the capacity findings. LZ-296, LZ-304 and LZ-305 retain their related
work. The separate scope-control repair reached `7eacd5560` in its owned worktree;
that candidate is not part of this review's `642384d7c` baseline.

## Additional operator finding: queued Auditor routing

This is a later operator finding, not a claim made by the Opus report.
It reproduces on `90db79ec0` with the existing runtime fixture:

1. Admit an Auditor plan without an explicit worker-model override.
2. Change the host's current native Auditor model before dispatch.
3. Dispatch. The new attempt records the admission-time model instead.

`dispatch.ts` reads `host.workerModel(workerAgent(input.workerAgent))`, but
excludes Auditor plans from `resolveTaskDispatchRoute()` and then selects
`plan.model`. The fresh native route is unused. The
[probe](auditor-route.probe.ts) expected `current-auditor` and observed
`admitted-auditor`; its assertion failed. All fixture data was temporary.

Architect received the reproduction for the existing native-agent/review routing
work. Pending dispatch should use current user settings while preserving explicit
overrides and already-running routes. This observation does not establish that
LZ-302's recorded model was unauthorized; its original plan may contain an
intentional selection. No running route or production record was changed.
