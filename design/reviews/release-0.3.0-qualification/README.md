# 0.3.0 assembled qualification — incomplete

Task LZ-322 (`e3e74daf-e554-4b98-81bd-f70c24654f06`), worker checkout
`8457b8d2-04f9-4b64-833d-79e8d85c253e`, based on `aecbf1ecb`.
No publication, tag, remote release, private-data import or Desktop reload occurred.

Continuation in checkout `af23b448-e46f-4fb3-994c-809ce2d21c07`:
[verification repairs and local responsive recheck](repair-20261201.md).
Quality and website dependency/type failures were repaired. The earlier assembled
suite still has unresolved producer failures; qualification remains incomplete.
The [retained fixture repair](fixture-repair-20261201.md) records subsequent
Architect-authorized bootstrap, recovery, lifetime and native-fixture corrections.
The subsequent [exact assembled diagnostic](assembled-e59a21d0.md) retains all
70 remaining failure identities and both standalone errors without truncation.
The [scoped fixture follow-up](scoped-fixtures-20261201.md) records 111 passing
fixture checks, the repaired SSR harness, the causal Automata repair and its
deterministic regressions, and preservation of colliding archive output. Broad qualification is
still failed; no live observation is inferred from those checks.

The [composed candidate record](composition-20261201.md) separates all later
assembled and installed results by revision. It records the reviewed startup
correction, generation-24 adoption repair, LZ-350–355 follow-ups, passing focused
composition checks, and attributed Desktop, Chrome and audio observations.
Fresh complete qualification of the final composition remains pending.

## Installed archive, 2026-11-30

Command:

```sh
bun run package:release v0.3.0 .cache/release-qualification-0.3.0-worker
```

The final run passed at 23:43:05 UTC on macOS arm64, Bun
`1.4.4-canary.1 (da867c60b)`. The ordinary packer built server and GUI in this
assigned checkout, staged and packed version **0.3.0**, and installed **0.3.0**
into a fresh temporary consumer with `bun add --ignore-scripts`. The archive
was 83,228,191 bytes, 1,623 files including bundled dependencies, approximately
0.26 GB unpacked. The checked declared payload contained 1,496 files.
These are observed archive facts, not a reproducibility or live-activation proof.

| Installed check                                                  | Actual result                                                                                                           |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Declared exports, workers, WASM/config, source, licenses, assets | Present; each declared staged payload file has its installed size                                                       |
| Staged package and entire installed `node_modules` native scan   | No native executable/addon found                                                                                        |
| Difftastic                                                       | WASM engine 0.71.0, changed result, no degraded fallback                                                                |
| Symbols/changed sections                                         | TS, TSX, JS, Rust and Python declarations/body changes                                                                  |
| CCCC                                                             | 1.7.0, complete, increased function complexity                                                                          |
| jscpd                                                            | 5.4.0, complete, introduced duplication                                                                                 |
| Gitleaks                                                         | 8.30.1, introduced secret found; source/secret absent from report                                                       |
| Fallow                                                           | Actual installed `dist/fallow-worker.js`; single/threaded complexity and threaded mutation/instrumentation, no fallback |
| Installed upgrade suite                                          | `bun test --timeout 120000 ./qualification/`: 9 passed, 0 failed, 118 assertions, 5 files                               |

The suite reuses the existing schema owners' tests, changing only their imports
to the clean installation's `src/`. It verifies fresh startup, a genuine
populated v0.2.1 fixture, repeat startup, incompatible generation refusal,
early/final migration rollback/retry, review-generation preservation, and
populated current-pre-release reads after repeat startup and synthetic workspace
removal. It asserts no fabricated integration reviews for old history.
The new populated rollback case compares every fixture table/row and schema before
and after a deliberately failing final installer, including an attempted history
update, then retries startup twice.

The v0.2.1 seed comes from the committed release-installer fixture, not rewound
current markers; see its [provenance](../../../test/upgrade/fixtures/legacy-v0.2.1.provenance.md).
Current pre-release records are explicitly synthetic. Removing their ordinary
fixture directory is **not** proof of native worktree cleanup. Fallow's mutation
smoke is **not** a full native test-quality audit.

Temporary staging/consumer databases and dependencies were removed. The local
archive, `qualification.json` (inventory and exact installed test output) and
command logs remain under `.cache/`; none is committed as source. Later README/
changelog link corrections are not in this observed archive; the runtime's
declared packaging check must rebuild the committed candidate.

## Failures and repairs

| Command                                                                                                         | Runs observed                                            | Repair/recheck                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun test --timeout 120000 ./scripts/release-package.test.ts`                                                   | First failed, next passed (1 test)                       | Fallow smoke used a below-threshold function, intentionally absent from complexity output. Replaced with an above-threshold fixture; actual installed analysis/mutation passed. This inherited resource probe deliberately stamps its archive 0.2.1, not the final release version.  |
| `bun test --timeout 120000 ./test/upgrade/populated-rollback.test.ts ./test/upgrade/pre-release-review.test.ts` | Two failures, then 2 passed                              | Read-only opening of the disposable WAL-mode copy failed; use the owned writable copy. Deleting a referenced task hit its FK before the injected error; change the injection to update attempt history, then throw. Full row/schema rollback and retry passed.                       |
| Packer command above                                                                                            | Two failures, then passed                                | Inventory incorrectly required packing controls (`src/.npmignore`) and staging-only `vendor/runntime/README.md`. Inventory now excludes the consumed control and follows the manifest's declared payload; it still rejects missing/truncated assets. No producer failure was waived. |
| `bun test --timeout 120000 ./test/release-qualification/contracts.test.ts ./test/upgrade/`                      | Initially 10 passed; final run 11 passed, 132 assertions | Includes populated rollback and repeat-workspace reads.                                                                                                                                                                                                                              |
| `bun test --timeout 120000 ./test/release-qualification/contracts.test.ts`                                      | 2 passed                                                 | Inventory negative controls and installed-import staging checks.                                                                                                                                                                                                                     |

Builds emitted Vite's inherited `inlineDynamicImports` deprecation warning.
No live host behavior is inferred from those builds.

## Walkthrough handoff and remaining limits

Architect owns integration/activation and the driver owns the regular Desktop
walkthrough. This table began as the original worker's handoff; later reported
observations are recorded in the composed candidate record, not retroactively
attributed to this worker or archive. Unobserved cases remain open.

| Case                                 | Remaining observation                                                                                                                                                                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upgrade preservation                 | Genuine prior-release and populated owned fixtures cover the task's transactional preservation contract. Private-backup execution is not authorized or added as a new acceptance gate. Earlier [LZ-304 results](../0.3.0-upgrade-preservation.md) remain historical.                        |
| Required native integration review   | Actual registered Auditor report, participating/combined checks, Architect judgment, source/target lineage and retained reads after eligible native cleanup. Schema tests are not native review.                                                                                            |
| Independent PR/trunk roots           | Two feature homes and trunk; correct target/scope, unrelated progress, review and cleanup/recovery.                                                                                                                                                                                         |
| Settings, Agents, Models, capacity   | Saved/current state, draft-safe navigation, exact native routes and live hierarchical capacity.                                                                                                                                                                                             |
| Changes                              | Real retained/landed content, Attempt/Newest scopes, source selection and native scrolling.                                                                                                                                                                                                 |
| Tasks, Radar, Trajectory             | Current tasks, dependency/progress layout, retained history/transcript reads.                                                                                                                                                                                                               |
| Budget/audio layout                  | Actual loaded wide/narrow layout, controls and status.                                                                                                                                                                                                                                      |
| Dictation, TTS, final-prose playback | Run each to completion; record recognized text and what was heard, not only UI transitions.                                                                                                                                                                                                 |
| Website                              | Independent public-site observations and a repaired local no-reload responsive check are [recorded](repair-20261201.md). Public deployment of the repair, external destination availability and untested browser limits remain open. Published install commands intentionally remain 0.2.1. |

Unsupported/unobserved hosts, platforms and GPU/audio environments remain outside
this evidence. No original private backup or live data was accessed or replaced.
This record does not accept the task or declare 0.3.0 release-ready.

## Decision log

- Source finding: the packer covered Review but not installed schema/Fallow
  producer contracts. Common cause: checkout tests did not exercise the package
  boundary. Repair: extend the existing packer's smoke, reusing owner tests and
  the shipped Fallow worker; no second packer or runtime owner.
- Source finding: export-only existence checks miss licenses/config/non-exported
  assets. Repair: compare the manifest-selected staged payload with the clean
  install. Tradeoff: this checks presence/size, not semantic correctness of every
  asset; actual producer probes cover execution paths.
- Qualification boundary: deterministic tests cannot establish native review,
  private-data preservation, GPU/audio or Desktop interactions. Keep those
  observations explicitly open for Architect/driver rather than invent receipts.
