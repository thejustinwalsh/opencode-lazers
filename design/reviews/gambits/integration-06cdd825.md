# Gambit integration review — round 1

Review `06cdd825-7464-489e-b229-2a6d8ba810e7`, task LZ-317. Staged candidate
`6a98e5c7c`; target `main`. Review changes append to that candidate; no Root build,
reload, push, Desktop launch or history rewrite was performed.

## Findings and decisions

| Source finding                                                                                            | Consequence                                                                                 | Repair                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `service.ts`: coordinator exceptions terminalized a run after native prompt admission                     | A live Builder lost its capacity reservation; Retry could start duplicate research          | Preserve the recorded child/input and admission through uncertain acknowledgements; retry observation rather than the logical run        |
| `service.ts`: creation and capacity awaits did not recheck cancellation                                   | Off could still prompt research or leave a late capacity admission occupied                 | Persist cancellation first, recheck after awaits, withdraw only the recorded input, release late admissions                              |
| `service.ts`: only `admitted`, not `already-admitted`, resumed creation                                   | Restart between child creation and its first prompt stayed in `creating` indefinitely       | Accept the capacity owner's existing admission and resume the same child                                                                 |
| `host.ts` / `inventory.ts`: native parent location retained `/var/...`, inventory used `/private/var/...` | A successful native initialization was rejected as a foreign child                          | Canonicalize observed directory spelling; read back new children before prompting                                                        |
| `host.ts`: completion was inferred from busy/idle timestamps                                              | Queued input, native restart work or another current input could be mistaken for completion | Read the job ledger, inbox, current retained input and active execution; reuse the planning host's exact-input Stop                      |
| `service.ts`: reply-read exceptions were treated as an empty final response                               | A temporary reader failure discarded a successful run                                       | Keep the durable run pending and retry its result read                                                                                   |
| `core.ts`: fire-and-forget Gambit tick was not drained during disposal                                    | A retiring coordinator could outlive its repository or continue prompting                   | Drain the local tick before closing storage; retain native intent for the replacement core                                               |
| `source-analysis.ts`: ordinary exports scanned forward into the next import                               | Duplicate imports, wrong source lines and inflated package-use counts                       | Bound declaration recognition; reject property calls and computed specifiers as direct literal imports                                   |
| `inventory.ts`: test files bypassed explicit source exclusions                                            | Owner-excluded test imports affected package research                                       | Use the selected source set for all source classes                                                                                       |
| `candidate.ts`: package/version lookup selected the first workspace                                       | Valid guidance for another workspace was rejected or misattributed                          | Match API/path evidence against the appropriate workspace row                                                                            |
| `service.ts`: unchanged inventory skipped the weekly review                                               | The explicitly selected weekly policy never revisited unchanged package use                 | Run the enabled weekly review even when local package facts are unchanged                                                                |
| `gui.tsx`: successful refresh erased an operation refusal                                                 | Missing-route and invalid-parent errors disappeared immediately                             | Separate status-read errors from action errors; clear stale project status and ignore late responses on session change; abort on unmount |

The Builder remains an existing project-core scheduler participant, not another scheduler.
Automata and Gambit machines both remain registered. Planning cancellation retains its existing
child/input authority; its implementation is reused, not replaced. No new acceptance gate,
model fallback, positive efficacy score or automatic initialization was added.

Additional existing files outside LZ-317's write scope:

- `src/runner/native-input.ts`: a default-preserving predicate parameter lets the owning retained
  reader ignore native restart notices without a second history reader.
- `src/models/agent-routes.test.ts`: the actual Models route test needed the newly registered
  Builder label. The declared `agent-route-apply.test.ts` was absent; this review also adds that
  scoped test with exact-route and stale-effort-removal assertions.
- `src/context/tools.test.ts`: its fixture lacked the required integration-review schema read by
  `lz-get-task`. Production installs that schema through the existing installation participant.
  Installing it in the fixture restores the unchanged frozen-map/source assertions.

## Native evidence and initialization failure

`bun test/gambits/native.fixture.ts` uses public OpenCode 2.4.2 SDK/Plugin/Schema APIs.
It has isolated database/config/data/cache directories, disables model discovery and file
watching, and intercepts every provider request in its child process. Unexpected URLs fail.
Seven scripted Builder requests execute actual native source reads, result delivery, the
configured `custom/m#high` route and the keyed project supplement. Native child completion also
produces parent reports; those are real native behavior and are counted separately.

The production `GambitService`, `ProjectIndex`, native read permission, SQLite stores and
`DelegatedAgentCapacity` run together. The probe covers:

- native queued input withdrawal without executing it;
- replay of an already-taken prompt without another Builder request;
- a native restart notice remaining part of the recorded Builder input;
- lost prompt acknowledgement retaining the same run and admission;
- replacement after creation but before the first prompt;
- canonical path aliases, final result extraction and capacity release.

The full coordinator probe initially failed after a **successful** native execution:
`ownsChild` compared canonical inventory `/private/var/...` with native `/var/...`.
Normalizing the observed directory fixes that demonstrated initialization failure; the same
probe now passes. A separate fresh test exposed `already-admitted` creation stalling.
These are causes, not waived failures.

The staging reason mentions an earlier initialization failure without its original command or
assertion. This review cannot establish that it had the same cause. A progress-tool request for
that log was refused because managed reviews are not active worker attempts; this limitation is
also carried in the managed report.

Probe-development failures were kept distinct from product defects: the public SDK initializes
plugins asynchronously, so the fixture waits for registration; automatic parent reports are
not extra Builder requests; intentionally replaying a taken ID can append an empty native
execution, so the adapter retains its transcript preflight. Early Effect/encoded-client DTO
typing errors were repaired with the pinned schemas. No external SDK installation, home setting
or exported variable is required beyond the repository's installed locked dependencies.

This is native protocol/tool evidence, **not** evidence of paid-provider reasoning quality,
websearch/webfetch service availability, citation accuracy or measured Gambit benefit. No paid
inference or external research request was made. A native host-process crash/restart is not
claimed: the probe replaces the project coordinator and exercises native restart input; the
composition's existing Automata native restart suite was also run.

## Checks actually run

Final declared checks, after the source repairs:

| Exact command                                                                                                                                                                  | Result                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run verify && git diff --check`                                                                                                                                           | Exit 0; automatic formatter/linter unchanged; existing repository lint warnings remain; no type errors                                                                        |
| `bun test --timeout 120000 ./test/gambits/`                                                                                                                                    | Exit 0; 28 pass, 0 fail                                                                                                                                                       |
| `bun test --timeout 120000 src/models/mapping.test.ts src/models/agent-route-apply.test.ts src/runner/delegated-agent-capacity.test.ts src/runner/lifecycle-dead-ends.test.ts` | Final exit 0; 33 pass, 0 fail across four files. Earlier 31-pass runs silently skipped the then-absent `agent-route-apply.test.ts`; it now exercises the owning route helper. |
| `bun run build:server`                                                                                                                                                         | Exit 0, review worktree only                                                                                                                                                  |

Additional checks:

| Exact command                                                                                                                                                                                                  | Result                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun test --timeout 120000 src/models/agent-routes.test.ts`                                                                                                                                                    | Initially 4 pass / 1 fail (expected labels omitted Builder); after updating that assertion, 5 pass / 0 fail                                                                                               |
| `bun test --timeout 120000 src/planning/host.test.ts src/planning/reviews.test.ts src/runner/lifecycle-machines.test.ts src/runner/native-input.test.ts src/runner/native.test.ts src/automata/native.test.ts` | Exit 0; 152 pass, 0 fail                                                                                                                                                                                  |
| `bun src/planning/host.native.probe.mjs`                                                                                                                                                                       | Exit 0; exact-input drains, preservation of foreign children and retry after foreign completion; zero cancelled-prompt model calls, three scripted foreign/report calls, three blocked discovery requests |
| `bun test --timeout 120000 src/models/server.test.ts src/projects/rpc.test.ts src/automata/callers.test.ts src/context/repo-map.test.ts src/context/architect-map.test.ts src/context/tools.test.ts`           | Initially 70 pass / 4 fail (`runner_integration_reviews` missing from fixture); after fixture installation repair, 74 pass / 0 fail                                                                       |
| `bun run build:gui`                                                                                                                                                                                            | Exit 0; bundle evaluates without a renderer global; existing Vite `inlineDynamicImports` deprecation warning                                                                                              |
| `bun test/gambits/native.fixture.ts`                                                                                                                                                                           | Final exit 0: native initialization/result/source tool/supplement/exact variant/lost-ack recovery/unprompted resumption all true, seven scripted Builder requests                                         |
| `bun test --timeout 120000 ./test/gambits/gambits.test.ts`                                                                                                                                                     | During diagnosis, 20 pass / 1 fail exposed the unprompted `already-admitted` restart; repaired and covered by final feature run                                                                           |
| `bun test --timeout 120000 ./test/gambits/ src/runner/lifecycle-dead-ends.test.ts src/runner/lifecycle-machines.test.ts src/models/agent-routes.test.ts`                                                       | Exit 0; 43 pass, 0 fail                                                                                                                                                                                   |

The feature command initially passed 16 tests on the staged candidate. Added regressions then
failed lost-ack and Off-during-create assertions; the native probe subsequently failed the
canonical-path assertion and the unprompted restart regression. Intermediate expanded runs
reported those failures; the final 28-test result follows their repairs, not a waiver or a
different environment. No intermittent failure was observed.

Focused mechanical iterations used `bun fmt`, `bun lint --fix`, `bun fmt` over the touched
Gambit/test files and then `bun check`. Early probe-authoring type checks failed (13 DTO/brand
errors, then two callback-signature errors); final `bun check` and declared verification pass.

Fallow before and after: `lz-fallow-audit({})` returned 0 introduced errors, 12 advisory
warnings, 21 inherited findings. An intermediate scan reported one introduced complexity
error in `dynamicImport`; consolidating the duplicate import/require parsing removed it.
Remaining warnings are static-reachability-estimated CRAP findings in tested inventory/native
lifecycle/parser paths. They are retained, not suppressed; no score is an acceptance gate.
