# Gambit evaluation and weekly maintenance

LZ-319 extends `GambitService`, the Gambits schema module and the existing
`gambitRevision`/`gambitRun` XState machines. It adds no scheduler, native resource
owner, task acceptance gate or model-route fallback.

## Reconciliation

| Existing authority                                                            | Extension                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delivery/records.ts`, immutable exposure receipts                            | Future optional trials use task/revision SHA-256 partitioning (`selective-randomized-v2`, probability 0.5). Legacy alternation stays observational. Required instructions and rescue guidance are never withheld.                |
| `delivery/evidence.ts`, runner nodes/checks/attempts/transitions              | Re-read 100 deliveries per service tick, cycling for late outcomes. One task/revision is one unit, not one check, repair or repeated tool read. Missing/truncated/unfinished checks remain unresolved.                           |
| Gambits schema, `TaskRepository.atomic`                                       | Append outcome fact versions; update only derived current pointers. Persist evaluator summaries, exact source-version links and XState eligibility changes in one transaction. Native/task/exposure history is untouched.        |
| Existing weekly due time, shared scheduler participant and delegated capacity | Claim the due time transactionally, snapshot review input, queue at most one run. Unchanged inputs create a completed skip receipt without native/capacity work. Off cancels maintenance through the existing cancellation path. |
| Existing native session/input IDs                                             | Replay saved review bytes. Reconcile a rejected effect before releasing admission: authoritative absence/missing input releases; an unreadable or admitted input preserves intent.                                               |

Context identity includes project, immutable candidate revision, exact package/API/
path applicability, exact provider/model/effort, trigger, attempt base commit,
current source revision/hash, acceptance, checks and constraints. Worktree overlays
with different source identities do not pool. The frozen orientation map and source
selection authority are unchanged.

### Deterministic estimator: `gambit-benefit/beta-log-ratio-v2`

The evaluator follows the explicit user clarification: automatically compare complete,
exclusively attributable ordinary runs under recorded assumptions. It replaces
V1's unavailable physical-bound premise, not the quality/non-inferiority rule.
No bounded experiment, budget gate, paid experiment or extra provider access is
introduced. Historical V1 facts/evaluations remain immutable.

For each matched context, independent correctness priors are `Beta(1,1)`.
Success means accepted/incorporated with settled passing checks and no subsequent
correction. Failed work is not a success. Unrelated cancellation is censored.
Interventions/multiple simultaneous Gambits are confounded; rescue, legacy
interleaving, absent controls, pending or censored units cannot support positive
or ineffective conclusions. At least 20 terminal units per arm are required.
V3 matches the task objective/scope and task/plan gates as well as route, start
commit, workspace mode and checked source/manifest/lock identity. The exact
worktree path proves attribution, not comparability. Competing eligibility is
checked in both arms before considering which candidates were actually exposed.
Post-promotion use is logged but does not become a randomized trial.
V4 adds owned integration-review rounds and combined checks to work accounting.
Multi-task plans may disclose attributable graph shares, but cannot form
independent per-task comparison clusters.

```text
pt ~ Beta(1 + treatment successes, 1 + treatment failures)
pc ~ Beta(1 + control successes,   1 + control failures)
delta = pt - pc

P(delta >=  .05) >= .95   => improving
P(delta <= -.05) >= .95   => harmful
P(delta >= -.05) >= .95   => correctness non-inferiority for economic decisions
P(abs(delta) < .05) >= .95 => correctness equivalence (not economic equivalence)
```

`posterior.ts` integrates `BetaPDF(t) * BetaCDF(t-margin)` deterministically:
integer log-factorials, incomplete-beta continued fraction (200 iterations,
relative tolerance `3e-14`), midpoint quadrature doubled from 512 to 131072 cells.
Two consecutive estimates must agree within `1e-7`, and integrated treatment
mass must agree with its CDF within `1e-6`. Unsupported counts (>100,000 for any
success/failure count), failed numerics and narrow unresolved endpoint posteriors
return no probability, not a guessed answer. Uniform-prior probabilities are
checked against their analytic triangular distribution.

Recurrence is a separate Bernoulli adverse outcome. Its >=5pp/95% harmful rule
requires complete recurrence ascertainment in both arms. Lexical absence is **not**
ascertainment; production records an observed recurrence or null.

An explicit regression attributed by an authorized same-project Architect cites
an actual settled failed verification after exposure, with an attribution reason.
This is an explicit reviewed attribution, not automatic causal inference from
error words. `Gambits.attributeRegression` validates the link and retires in the
same transaction as the immutable attribution/evaluation receipt. It cannot
promote anything. Cost cannot override a concrete attributed regression.

### Separate cost / active-effort rule

Both metrics use complete, non-overlapping measured components:

```text
net per experimental unit =
    successful work + failed work + delivery + research + review + revision
    + initialization / explicitly recorded observed amortization units

mean net per accepted unit = sum(net for ALL units) / successes
```

The recorded basis covers unsuccessful work and all recorded Builder runs,
including failed/retried and unchanged-review runs. Every observed exposed task
unit, including failed/pending/censored units, shares initialization/review
overhead equally; if a task exposes multiple candidates its share is divided
between those candidates. No future task receives an allocation. Delivery context
is already in actual worker calls/spans; research and revision are already in
Builder initialization/review calls. Those included components are not charged
twice. Missing components remain null, never zero.

Native child completion notices can wake paid Architect generations. Entire
report-only parent histories are qualified against saved child bindings and
native `metadata.source=subagent/childID`: worker reports belong to that task;
Builder reports enter shared overhead once. Ordinary user input, unrelated
children, a missing report or pending native work makes that parent unresolved.
Runner outcome notices can separately resume a different Architect. Count that
recipient once only when the journal's carrier belongs exclusively to this task
and the complete native history matches its exact notice binding. Pending,
retargeted, mixed or otherwise unverifiable carriers remain unresolved.
No timestamp boundary or partial shared-session allocation is inferred.

Integration review accounting follows the runner's saved review ID, selected
task, rounds, prompt IDs and exact routes. The native review prompt carries the
binding only after the recorded Auditor's session/worktree/route check. A reused
session qualifies once if its whole input history belongs to that single review
and task. It includes failed and superseded rounds with measured usage. Missing
inputs, shared sessions, unsupported provider retries and mismatched routes
remain unknown. The parent account includes the review's native completion
report once. Checks the Auditor itself runs are already in its assistant spans.

Separate runner graph effects record their accepted participant set. Settled
check spans, including failed checks with usable receipts, are unioned per
graph workspace. When the complete participant set is observed, that effort is
divided equally over its task units. Missing participants, resource cleanup or
phase receipts, or overlapping spans with different participant sets leave
effort unknown. Graph receipts do not add assistant usage.

For each arm and metric let `X` be full allocated net cost/active elapsed effort,
and `Y` be acceptance (0/1). The deterministic delta-method interval uses:

```text
R = sum(X) / sum(Y)
Vlog = sum((X - R*Y)^2) / ((n-1) * n * mean(X)^2)
L = log(Rt / Rc)
SE = sqrt(Vlog_t + Vlog_c)
[lower, upper] = exp(L +/- 1.959963984540054 * SE)

upper < .95 => supported economic improvement
lower >= .95 => rules out improvement beyond the practical threshold
```

This is an **asymptotic, model-dependent 95% normal interval**, not a bounded or
distribution-free guarantee. Assumptions: independent task/revision clusters,
exchangeable work within the exact context, finite second moments and adequate
normal approximation at the observed sample size; accrued shared overhead is
conditioned on its measured value. At least 30 complete units and 20 accepted
units per arm are required. An observed unit contributing over 10% of an arm's
total, invalid/nonfinite moments, zero denominators and incomplete/mixed cohorts
remain unresolved. No clipping, sample maximum used as a bound, or deletion of
overruns is permitted. The legacy optional `upperBound` field is read-compatible
but is not a requirement of the log-ratio rule.

Cost-only (otherwise effort-only) promotion also requires correctness
non-inferiority. No-benefit retirement requires correctness equivalence and both
fully covered metrics ruling out practical improvement. Unknown economics cannot
prove no benefit. Quality improvement may qualify without a price; its missing
price remains null. These are separate conditional tests, not a claim of
simultaneous distribution-free confidence across all decisions.

### Production measurement chain

```text
saved owner creation/input receipt + ordinary native messages + terminal totals
  -> existing transcript fold (privacy-safe five-category/span metadata)
  -> Managed Usage: exclusive creation-owned operation qualification
  -> Models: existing category/quote/decimal valuation
  -> Trajectory: measured per-session span union, including runner checks
  -> Gambits: disjoint observed-cohort allocation
  -> immutable accounting sources -> observation facts -> evaluator -> XState
```

Asynchronous pricing occurs before the evaluation write transaction. The source
projection retains exact native metadata, selected price pins and allocation
identity; observations link those immutable versions. Repricing, late usage,
new maintenance costs and observed-cohort growth append facts and evaluations.
Mixed cached market epochs cannot qualify money; this does not erase measured
effort. Mixed cohort versions or unread assignments cannot qualify economics while the
20-receipt reconciliation cursor catches up. The upfront reservation checks
that its supporting observation and price sources are still current, including
between slices.

The existing cursor advances through eight Builder runs and at most eight
parent operations per tick, with one cached-market stamp read. Builder, native
session and transcript writes invalidate the sweep; a price refresh starts a
new sweep. Completed unchanged sources reuse their valuations. The cursor
survives restart, and incomplete work cannot authorize economic delivery.
Worker attempts, review rounds, notices, transcript rows and graph receipts
also have explicit read limits; exceeded coverage is unresolved, not clipped
into a positive decision. SQLite aggregates current shared overhead once per
delivery slice; observations reference a publication position instead of
copying every overhead link. This is a bound on fetched rows and valuation
operations, not a claim of constant SQL or statistical evaluation time.

### Lifecycle and rewrites

Promotion: candidate -> active. Harm/no benefit: candidate/active -> retired.
Corrected/unresolved support retracts active eligibility to candidate through
XState when no other matched context still supports eligibility. Retirement never revives an older revision,
rewrites an accepted task, retracts already delivered instructions or deletes
evidence. New applicability/action revisions start as candidates with no inherited
posterior. A Builder rewrite identical to the latest action/applicability returns
that original immutable revision, including its retired status.

Review snapshots include at most 50 latest candidate summaries/originals, with
that limit stated to Builder. `lz-read-gambit` exposes paged evaluation summaries
alongside the original exposure/native evidence. The changed-data key excludes
Builder replies, review receipts and their allocated fees, so an unsuccessful unchanged rewrite cannot
schedule itself indefinitely. Manual Review now remains an explicit paid action.
Restart, missing parent, disabled route and failure preserve run receipts.
A review deferred before native creation does not consume its data watermark.
Ordinary work-source corrections and retirement still change the review key.

## Evidence and limits

`test/gambits/evaluation/` covers analytic probabilities, quality/harm, sparse/
confounded/missing/pending/censored data, non-inferiority, full-net accounting,
cost-only/effort-only/no-benefit rules, recurrence, immutable late corrections,
atomic rollback/retirement, fresh revisions, coalescing, Off, no-new-data,
missing parent and rejected native creation/capacity release.

`test/gambits/native.test.ts` runs the public pinned OpenCode 2.4.2 embedded
Effect SDK with isolated storage and scripted provider transport, no listener or
paid inference. Its native session/inbox/message/job reads exercise original
input admission, lost acknowledgement, unprompted restart, cancellation and
the rejected-creation/absence settlement. Seven child model requests produce
four native child-report requests; one explicit runner-shaped synthetic notice
exercises Architect admission and measured result delivery. One further
exact-input integration Auditor call and its native report bring the total to
**fourteen** scripted requests.
The rejected creation dispatches no model request. This is native
mechanical evidence, **not** measured production efficacy or provider availability.

`production-economics.test.ts` feeds ordinary task/delivery/creation/check receipts
and native-shaped messages through the actual metadata, Models, collector, SQL and
eligibility path. It exercises cost-only/effort-only promotion across distinct
isolated workspace paths, failed work, independently routed outcome accounting,
conserved initialization/review/retry allocation, late overhead retirement,
missing prices, new observed amortization units and shared/auxiliary/failed-call
gaps. It does not seed `observeIn` economics. Fixture assignment partitions are
deliberately selected test cases, not evidence of real efficacy.

The pinned native probe also projects and values an actual owned Builder run's
two scripted model steps (24 synthetic-quote USD, not a real price/bill), plus all
five report/notice generations (60 synthetic-quote USD). It verifies the producer fields and ownership mechanics,
not a live savings experiment.

Remaining limits: market inference USD is not a historical invoice or external
tool-service bill. Assume no unrecorded external inference. Active elapsed effort
means measured provider/tool execution spans, their per-session union with runner
checks, and recorded inventory execution spans; it is not CPU time, human labor
or task wall age. Missing spans stay unknown. Shared/reused input sessions, mixed
Architect report histories, native
provider error/retry histories, compaction, unmeasured auxiliary usage or
unsupported child/tool work cannot supply complete economics. A graph check
whose duration cannot be assigned makes active effort unresolved without
erasing known inference money. Legacy Auditor prompts without the native
ownership marker remain unresolved. General live-session
reenrollment remains unavailable; this feature does not bypass that host barrier.
No production efficacy or savings are claimed. Ordinary dispatch remains independent.

No Desktop reload, installed-plugin qualification or paid experiment was run by
this worker. Integration/Desktop validation belongs to Architect.
