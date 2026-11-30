# Gambit delivery — LZ-318

## Reconciled owners

| Concern                                                                          | Owning source / extension                                                                                                                                          |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Explicit initialization, actual package use, immutable candidates, Builder route | Existing `src/gambits/{service,inventory,candidate,store}.ts`; unchanged research admission                                                                        |
| Current applicability                                                            | `delivery/prepare.ts` scans through the project-owned `ProjectIndex.readPackageFile` and current source definition, not the frozen plan map                        |
| Selection                                                                        | `delivery/selection.ts`: project, latest non-retired revision, exact package/version/workspace/API/path, instruction abstention, then lexical overlap              |
| Upfront delivery                                                                 | Registered `lz-get-task` readable worker packet; originals/examples/sources through permission-checked `lz-read-gambit`                                            |
| Repair                                                                           | `WorkerPreparation` appends to its existing authorized prompt, including retained same-worker repair; original failure brief and defect remain intact              |
| Architect correction                                                             | Registered recovery tool → existing checkpoint claim → enrichment → the same confirmed steer; detector status requests are not enriched                            |
| History / controls                                                               | Existing Gambits section; delivery/original/check/lookup windows use shared streams and policy writes use RPC; no Tasks dashboard                                  |
| Evaluation input                                                                 | Existing Gambits SQLite schema owns immutable deliveries and lookup measurements; evidence is joined to runner checks/transitions/attempts, not copied transcripts |

Thin registration changes outside the initial file list reuse the canonical core/index, tokenizer, route resolver, and existing schema registry. No new scheduler, lifecycle, model route, native input owner, local-model requirement, acceptance gate, or source authority was introduced. Root design drafts were read only.

## Policy and evidence

`selective-interleave-v1` ranks applicable records and selects up to three distinct actions. Candidate trials and all delivery can be disabled independently of the existing research interval. Nothing initializes or invokes inference on lookup, mount, load, or reload.

Eligible proactive candidates alternate **with / without** in durable assignment order, separately for each immutable candidate. Replays keep the same assignment; a changed candidate revision starts fresh. This is deterministic interleaving, **not randomized controlled evidence**. Receipts record assignment ordinal, target rate, conditional inclusion probability (0 or 1), competing candidates, route/effort, native bindings, exact text, `o200k_base` count, provenance and Unix milliseconds. Active advice is fixed; rescue is never withheld for an experiment.

Applicability uses current checkout manifests, lock resolution, imports and canonical source selection. Missing/ambiguous/denied inputs abstain rather than borrowing another worktree's version. API coverage requires direct imports within the matching task/candidate paths of the exact package/workspace row; an unrelated sibling file cannot supply the match. It does not resolve wrappers, transitive use or arbitrary runtime calls. Existing bounded inventory coverage limits remain authoritative.

Conflict handling conservatively abstains on overlapping task constraints/exclusions and omits action text already in the packet/correction. It is not a semantic judge of arbitrary instructions. Every body explicitly remains subordinate to user/project instructions, acceptance and scope.

Deliveries deduplicate by immutable candidate, task revision, attempt and trigger. Upfront rereads cannot re-expose that candidate on the attempt; distinct correction/repair inputs are distinct rescue triggers. Task packets require the exact assigned worker agent. Repair lookup finishes before the existing final admission checks; a deferred repair does not reserve exposure. The checkpoint uses its own message ID while preserving the original assigned message ID. A claimed/unknown native send is not retried by this feature. A prepared packet is not proof of provider/model consumption.

Check links require subsequent check start timestamps and identify real stored evidence, attempt, artifact and result. Normalized lexical pitfall/output overlap labels a failed check's possible target recurrence. Interrupted or incomplete checks, and checks other than a checkpoint's explicitly named command, cannot establish recurrence. Absence of target text does **not** prove the target ran or was corrected. Repair links come from the same selected failed checks as the runner's failure brief; earlier failures stay in `runner_evidence`. Checkpoints retain their original guidance/check and delivery/consumption authority.

Lookup rows include reread/no-match/unavailable work. Each receipt references its lookup (`preparationID`); count lookup elapsed time once, not once per competing candidate. Tokens count actual prepared advice, not a fabricated inference charge. Full task effort/usage remains in the existing Trajectory/managed-usage owners. Missing usage/prices, expansion overhead, initialization/review costs and unmeasured active effort must remain unresolved in any net-cost estimate. No benefit, promotion or correctness non-inferiority claim is made here.

Evidence labels are `rescue-observational`, `confounded`, or `interleaved-observational`. History remains available after candidate retirement and source/workspace cleanup. Readers page deliveries, lookup overhead and check evidence; bounded correction links disclose truncation.

## Verification record

Production-wired regressions live in `test/gambits/delivery/`:

- Registered task packet, original expansion and concurrent/repeated reads.
- Disabled/uninitialized operation, trials Off, denied manifest/lock/source reads, current lock/API overlays.
- Wrong project/version/workspace/API, retirement, conflicting task instructions, duplicate advice, fresh immutable revisions.
- Optional interleaved assignments and required rescue.
- Registered checkpoint admission/replay/unknown acknowledgement, unchanged diagnosis/check and exact same bound steer.
- Actual runner check → repair producer, plus retained repair preserving attempt/session/workspace/route/input history.
- Subsequent actual check evidence links, original error preservation, observational labels and reads after source removal/retirement.

These are fixtures: real SQLite, source parsing, tokenizer, filesystem, Git and shell checks, with scripted native transports. They establish mechanics, **not** a native-provider performance benefit. The new Git fixture commits use the environment's configured identity/signing, without overrides. No SDK installation, home configuration changes, paid inference, preview server or window reload was performed.

During diagnosis, `bun check` first found a permission-context projection mismatch, then an overly generic fixture `Schema.brand` helper; both were corrected and the next typecheck passed. The initial delivery suite failed on fixture non-UUID attempt IDs and noncanonical temp paths; its rerun passed 5/5. Adding real producer tests exposed fixture-only missing admitted-agent/idle facts and a shared-checkout uncommitted source setup; those were fixed without weakening production assertions. Focused producer reruns passed, including retained same-worker repair.

Final combined checks and bundle results are reported in the task handoff. Runtime acceptance remains separate.

The quality checker rejected the first history GUI RPC path. History was moved to registered shared-stream windows (including originals and subsequent check results); only the genuine policy write was added to the write registry. The next quality run caught three stream-value JSX typing errors, corrected by explicit display conversion. Neither check was bypassed.

Fixture measurements from two observed suite runs:

| Selected source files | Advice tokens | Initial lookup | Reread lookup | Exposures |
| --------------------- | ------------- | -------------- | ------------- | --------- |
| 1                     | 133           | 27.01 ms       | 25.71 ms      | 1         |
| 1                     | 140           | 26.73 ms       | 27.42 ms      | 1         |

Counts include the exact generated task/candidate identifiers, so token counts vary with fixture IDs. Timings are process-local fixture observations, not a cold-cache qualification or a large-repository/native-provider benchmark. Both rereads produced no second advice body or trial. No inference charge, benefit estimate or active-effort comparison is established.

## Native observation limits

No live Desktop plugin was installed or reloaded from this isolated worker checkout. Architect owns the integrated Desktop walkthrough: inspect selective guidance on real eligible work, the existing recovery correction, policy Off/no-local-model behavior, and receipt disclosure. Do not manufacture a failing product task for a control. Native model consumption, measured market cost, active-effort benefit and automatic promotion remain unproven by these fixtures.
