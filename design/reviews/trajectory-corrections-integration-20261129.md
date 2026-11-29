# Trajectory corrections integrated, 2026-11-29

Four Opus implementers addressed the findings in
[the trajectory audit](trajectory-self-improvement-audit-20261129.md).

| Correction               | Integrated behavior                                                                                                                                                                                                                                             | Commit      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Retry context            | `VerificationReview.retryDecision` binds the retry to the preceding attempt. `repairFailureBrief` carries its reason and failed checks; a newer resume retains precedence.                                                                                      | `f29884bbb` |
| Check reporting          | Implementor distinguishes declared commands from variants and names external setup. Architect investigates unresolved failures and asks the native question when no clear path remains. Recovery runbooks reserve cancellation for unwanted or superseded work. | `f29884bbb` |
| Warning-only audits      | `needsRepair` distinguishes warnings from errors or a failed audit verdict. Warnings reach acceptance and accompany repairs caused by actual check failures. Old receipts remain unchanged.                                                                     | `f29884bbb` |
| Failure before recapture | `candidateUndecided` keeps checks on their recorded candidate. `captureFailedWorkspace` preserves later work for repair without replacing the failed result. Failed combined checks retain their workspace. Snapshot messages no longer claim verification.     | `8a10abe9`  |

The first snapshot proposal inferred file ownership from timestamps. Its replacement added a two-pass acceptance policy. Both proposals were removed before integration. The integrated correction adds neither policy nor candidate lifecycle events.

## Checks

- Composed retry, Fallow, audit and guidance tests: 75 pass, 0 fail.
- Candidate-capture regressions: 11 pass; 7 fail on the implementer's clean HEAD comparison.
- Final runner suite: 1,286 pass, 4 skip, 3 fail across 127 files. The failures match the recorded baseline: `cleanup-convergence` bounded native fallback, `runtime-start-routes` disposed follower Start, and `runtime-combined` reviewed merge cleanup.
- `bun run verify`, GUI build, GUI bundle evaluation and server build pass.

## Limits

Passing checks that continually write new unignored output can still repeat verification; the demonstrated failing-check loop is corrected. Build output can enter a failed attempt's preserved repair snapshot once. Source is not silently excluded to prevent this. The specific Cargo output ignore already landed as `33dcc0e13`.

Legacy check effects without the new `messageID` field retain their previous capture behavior. No migration rewrites historical checks or decisions. Takeover resubmission with build output and a crash between the Git ref update and the database transaction lack new dedicated tests. These corrections have no new Desktop walkthrough result; the checks above are source-level and build results.
