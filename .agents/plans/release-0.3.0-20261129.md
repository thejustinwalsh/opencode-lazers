# LAZERS 0.3.0 delivery

Authorized 2026-11-29. This extends the current roadmap and preserves active
workers, retained candidates and the reserved external Opus Settings UI.
Runtime records remain authoritative for execution state.

## Required integration review

```text
Implementor candidate + checks
             |
Architect reviews and stages a coherent combined candidate
against its intended trunk or feature target
             |
Native Auditor: adversarial review, fixes, affected checks
             |
Architect: final judgment, integration, completion records
             |
Dependent dispatch and eligible owned-resource cleanup
```

Make this a recoverable XState lifecycle registered in `lifecycleMachines`,
not a prompt convention or a Fallow score gate. The current integration
recording paths validate accepted artifacts and target containment but do not
require a native Auditor review of the staged composition.

Bind the review to the existing selected target, staged candidate and actual
participating task/attempt/source identities. Preserve both the Implementor's
candidate and the Auditor's corrected final commit in integration lineage.
Auditor fixes must not create replacement implementation tasks or erase earlier
checks, attempts, source commits or useful work.

Use the native `auditor` agent, existing configured model mapping, delegated
capacity, tools, audit/review history and scheduler. Read the newest saved
agent/model assignments at dispatch and record the selected provider, model and
effort on that run. Live Models edits are authoritative; older routing prose
must not overwrite them or become a hardcoded model gate. Running attempts
retain their recorded routes.

The durable result contains findings, fixes/actions, actual affected check
results, final commit and remaining concerns. Architect makes the final
integration decision; a successful Auditor run does not integrate automatically.
Do not add evidence hashes, proof ceremonies or analyzer-score acceptance gates.

After Auditor fixes, rerun relevant participating-task behavior checks and the
combined integration checks. Surface omitted or uncertain relevant coverage to
Architect; formatting alone cannot establish behavior coverage.

Use the actual registered `auditor` agent and loaded instructions, not a General
agent described as an Auditor in its prompt. Reuse the driver's direct-Auditor
repair rather than adding another admission microtask or requiring every direct
review to have an Implementor runner assignment. The required integration-review
lifecycle still uses existing capacity accounting for its managed executions.
Global/project/root ceilings govern scheduler-dispatched work, not direct
Architect planning/research/review children. Preserve that direct-delegation
exemption; the separate Planner-author split remains shelved.

A completed review requires a validated report containing findings (possibly
empty), fixes/actions, actual checks/results, final commit and remaining concerns
(possibly empty). Idle without that report is not completion. Append Auditor
fixes without rewriting recorded history; preserve original artifacts and prove
the corrected final candidate landed before releasing its dependents.

Architect rejection or failed checks returns useful retained work to Architect
repair/recovery controls, not an automatic role handoff or unlimited inference
loop. Architect chooses the repair, reruns affected checks, and carries the work
through integration; recovery must not become an abandoned stalled state.

Before review completion and final Architect judgment, task/plan integration
controls must not record the reviewed candidate as landed, release its dependent
work or start its integration cleanup. Test both managed feature targets and
legacy trunk entrypoints, including task and whole-plan integration.

Failed, interrupted or uncertain review execution must notify Architect with
useful recovery actions. Preserve the same review's native session, candidate,
commits and partial results across restart; reconcile native activity before
resuming. Do not duplicate a still-running review or block unrelated plans.
Review the coherent candidate, not each file or individual edit.

Existing selected-target and plan-home authority remains authoritative.
Coordinate with LZ-296 rather than introducing another workspace registry,
scheduler or source identity. Changes to a reviewed candidate or target use
normal explicit review/reconciliation, not an additional hashing gate.

Architect may reconcile unrelated target-head movement and reuse an unchanged
reviewed candidate/range. Changed candidates, reviewed ranges or target identity
require renewed Auditor review; target movement alone is not an automatic rerun.
Reuse existing target-reconciliation controls and record Architect's reasoning.
Path-disjointness alone does not prove semantic independence. Architect reviews
the moved target and repeats affected combined checks when behavior risk warrants
it; no additional path-overlap or hashing acceptance gate is authorized.

## Automatic transactional upgrades

Installed-plugin startup must automatically migrate an existing database to the
current schema before new runtime behavior uses it. Reuse the existing schema
ownership/generation and startup mechanisms; do not introduce a parallel
database or require users to clear their data.

Use a coordinated normal service upgrade/reload: prior-version LAZERS processes
must stop before migration, while native sessions, tasks and retained work remain
preserved. Simultaneous old/new database writers are outside this release's
compatibility contract. Document and test that operational boundary.

Build the genuine prior-version fixture from the existing `v0.2.1` tag's schema
or published release installers, with recorded provenance and synthetic data.
Do not generate it from current installers with rewound version markers. Assert
that the old fixture really lacks the structures introduced by the upgrade.
Failed or incompatible upgrades fail load with a useful reason and retry from
committed state on the next load; do not start partially initialized features.

Preserve tasks, plans, attempts, trajectories, stored reviews/audits, pinned
comparisons and sources, settings and integration history. Already-integrated
work remains integrated. Do not synthesize Auditor reviews for older rows.
Unintegrated work keeps its identity and useful resources while entering the
required review flow when it reaches integration.

Version bookkeeping and schema/data changes must commit transactionally.
Failure rolls back the migration and its version markers, leaving the database
retryable without partial schema, deleted history or started runtime side
effects. Distinguish required transactional migrations from existing bounded,
resumable derived-view backfills.

Verify a fresh install, an existing-database upgrade, repeat startup and an
injected migration failure followed by a successful retry. Exercise normal
registered reads and integration eligibility after upgrading, not only table
counts. Use deterministic preservation fixtures in committed tests.

The driver has a consistent private pre-upgrade backup and receipt for the
installed-upgrade walkthrough. Operate on an owned copy when testing migration;
never modify the backup, replace the live working database with it, commit
private records or include them in release assets. Allow legitimate new live
work beyond the backup baseline when comparing preservation.

## Existing product work

| Outcome                                     | Existing owners               | Required evidence                                                                                                         |
| ------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Retained Changes renderer crash             | LZ-303                        | Real Solid/Pierre failing-baseline regression, lifecycle fix, assembled regular Desktop LZ-285 Attempt/Newest walkthrough |
| Durable and symbol-backed Changes consumers | LZ-290                        | Actual landed and pinned comparisons, discussion/draft/navigation/symbol consumers                                        |
| Durable PR/trunk homes                      | LZ-296                        | Two independent feature roots plus trunk, correct source/target/recovery/cleanup, truthful admission and blockers         |
| Progressing plan/PR Changes scope           | LZ-298                        | Actual branch range and native/selected PR association, worker-only sources kept separate                                 |
| Setup and agent producers                   | LZ-292, LZ-293, LZ-294        | Truthful setup, canonical supplements, real native custom-agent inheritance                                               |
| Hierarchical capacity                       | LZ-299                        | Global/project/root ceilings, shared accounting, live changes and unrelated-root progress                                 |
| Coherent Settings UI                        | Reserved external Opus LZ-295 | Implemented producer contracts, draft-safe settings and actual regular Desktop controls                                   |
| Native event subscription simplification    | LZ-302                        | One shared filtered subscription per type set, handover/resync and retained fanout                                        |

Keep the existing task IDs, routes and workspaces. Functional API dependencies
remain; roadmap order, shared project identity and registration/schema files
alone are not whole-plan prerequisites. Integration order does not require
serial implementation. Use actual write reservations and delegated capacity.
The current project cap is three, not a product maximum.

The complete Changes consumer outcome also includes **LZ-306**, the linked
**Continuous plan identity and landed-head discovery** slice in
`changes-reading-pass-20261128.md`: identify registered targets before any
landing, and automatically stream paginated landed-head choices without manual
Load more. LZ-298 remains legitimately integrated at `c07261222`; this follow-up
does not hold its integration records or cleanup. Preserve the active upgrade
producer and other roadmap owners.

## 0.3.0 package and release qualification

After the implemented product contracts are integrated, prepare the complete
0.3.0 package, upgrade/release notes and reproducible release checks. Reuse the
existing build, package and installed-smoke scripts. Include every exported
entrypoint, worker script, WASM/config asset, license and runtime file needed by
the installed package; source-checkout success is insufficient.

Run automatic formatting/lint fixes, types and behavior tests for the assembled
release, server/GUI builds, package contents and clean installed-package smoke
checks. Verify automatic migration on the installed package, repeat startup,
rollback/retry, and retained history access after cleanup.

Architect owns candidate composition, Auditor review, final integration records
and eligible non-forced cleanup. The driver loads the integrated build in the
regular Desktop instance and exercises Changes, PR/trunk, Settings/concurrency
and the upgrade-preservation walkthrough. No isolated Desktop profile.
Deterministic tests and a delivered fix do not establish that walkthrough.

Record actual failures, repairs, check results and remaining concerns. Prepare
the release artifacts and notes; do not infer authorization to publish to npm
or create a remote release from a request to prepare the package.

## Task boundaries and dependency policy

Add two coherent infrastructure features: required native integration review,
and transactional installed-plugin upgrades. Keep implementation, fixes and
tests with each owner. The upgrade producer publishes the actual schema-only,
pre-core installation boundary. The integration-review consumer registers its
new durable records there rather than adding another late constructor migration.
That is their producer/consumer dependency; shared filenames alone are not.
Coordinate actual source conflicts with active work. Do not block all
infrastructure behind the product roadmap.

Continue the product tasks above rather than duplicating them. The final
package/qualification task consumes their actual integrated contracts and the
two infrastructure features. Give that release plan the real whole-plan
prerequisites once its producer plan identities exist; do not attach those
prerequisites to the independent infrastructure work.

Completion of these two infrastructure tasks is an infrastructure milestone,
not completion of the entire 0.3.0 request. Product integrations, the private
owned-copy upgrade walkthrough, actual regular-Desktop behavior and final
package qualification remain required release outcomes under their named
owners. Record those observations in the consuming release plan; do not turn
post-integration driver walkthroughs into a circular pre-integration human gate.

## Grounded implementation findings

- `src/storage.ts:664-691` already commits each schema installer and its
  generation together. Preserve that authority rather than inventing another
  version ledger.
- `src/core/load.ts:52-96` prepares stores through several separate commits.
  Review stores install later from registration, after core acquisition.
  Whole-upgrade rollback therefore requires a schema-only preparation phase,
  not merely a transaction around existing constructors.
- `src/storage.ts:453-456` publishes connection `once` keys when callbacks
  return. A rollback must not leave those keys marking an installation complete.
  The advice/projects key at `534` also lacks their generations.
- Runner index workers and schedule/projection hooks must start after the
  schema transaction commits. Keep paced derived backfills resumable outside
  the structural transaction.
- `context_repo_snapshots` currently installs outside the schema-module
  inventory. Reconcile the required persistent module inventory without
  deleting unrecognized user/history tables.
- `src/runner/integration/record.ts:292-391` records accepted artifacts and
  moves a plan toward cleanup without native integration-review coverage.
  `plan-commands.ts` permits task integration independently of plan state;
  both that entry and whole-plan integration need the required review check.
- `src/runner/auditor-report.ts` starts a durable Fallow report. It is not a
  native adversarial integration-review execution.
- `scripts/release-package.ts` already builds, stages, packs and installs a
  clean consumer, with all five Review producer probes. Extend that installed
  acceptance for populated upgrades and required review; do not repeat the
  same smoke through a second package implementation.
- Main's manifest is still `0.2.1` but contains the forthcoming Review assets;
  it is not the published repair-only 0.2.1 payload. Qualify both a genuine
  prior-version fixture and current pre-release databases.

Use the existing storage rollback, load-contention/reload, runner-store,
projection and pinned-review fixtures. The private backup walkthrough adds real
preservation evidence; it does not replace deterministic rollback/retry tests.
