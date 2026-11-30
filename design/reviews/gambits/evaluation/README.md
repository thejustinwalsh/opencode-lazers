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

### Deterministic estimator: `gambit-benefit/beta-net-v1`

For each matched context, independent correctness priors are `Beta(1,1)`.
Success means accepted/incorporated with settled passing checks and no subsequent
correction. Failed work is not a success. Unrelated cancellation is censored.
Interventions/multiple simultaneous Gambits are confounded; rescue, legacy
interleaving, absent controls, pending or censored units cannot support positive
or ineffective conclusions. At least 20 terminal units per arm are required.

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
relative tolerance `3e-14`), midpoint quadrature doubled from 512 to 16384 cells.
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

The recorded basis must cover the entire comparison, including unsuccessful
work and overhead. Initialization allocation must cover its full measured cost
across the observed amortization cohort, not hypothetical future successes.
Null components/basis and exceeded predeclared bounds are incomplete, never zero.

For each metric, unit totals are bounded by an explicitly recorded **ex ante**
physical bound `B`, not the observed sample maximum. For arm size `n`, use
`r = sqrt(log(8/.05)/(2*n))`. Simultaneous 95% Hoeffding intervals cover the four
means (net and success in two arms). Ratio bounds divide cost bounds by the
opposite positive success bound. Promote cost-only (otherwise effort-only) only
with correctness non-inferiority and:

```text
treatment upper net/accepted < .95 * control lower net/accepted
```

No-benefit retirement requires correctness equivalence **and** both fully covered
net metrics ruling out practical improvement:
`treatment lower >= .95 * control upper`. Merely failing a benefit threshold
is not proof of no benefit. Unknown economics therefore cannot cause ineffective
retirement. Quality improvement can qualify independently of an unknown price;
the unknown price is still reported as null.

### Lifecycle and rewrites

Promotion: candidate -> active. Harm/no benefit: candidate/active -> retired.
Unresolved: no eligibility change. Retirement never revives an older revision,
rewrites an accepted task, retracts already delivered instructions or deletes
evidence. New applicability/action revisions start as candidates with no inherited
posterior. A Builder rewrite identical to the latest action/applicability returns
that original immutable revision, including its retired status.

Review snapshots include at most 50 latest candidate summaries/originals, with
that limit stated to Builder. `lz-read-gambit` exposes paged evaluation summaries
alongside the original exposure/native evidence. The changed-data key excludes
Builder replies and review receipts, so an unsuccessful unchanged rewrite cannot
schedule itself indefinitely. Manual Review now remains an explicit paid action.
Restart, missing parent, disabled route and failure preserve run receipts.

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
the new rejected-creation/absence settlement. Seven scripted model requests
remain seven: the rejected creation dispatches no model request. This is native
mechanical evidence, **not** measured production efficacy or provider availability.

Current native cumulative token snapshots and wall time do not establish complete
priced net cost or active effort. The production collector intentionally emits
null economic measurements; **cost/effort-only production promotion is unavailable
until a complete factual measurement basis exists**. The executable rule is
exercised with deterministic full-coverage fixtures, not fabricated native costs.
No positive efficacy or savings are claimed, and no new instrumentation or price
source authority is invented. Ordinary task dispatch remains independent.

The missing producer is not just a shortage of observations:

| Existing measurement source                               | Why it cannot supply a complete net metric                                                                                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/models/task-valuation.ts`, `observedUsageEstimate`   | Prices retained worker calls only; explicitly excludes Architect, review, integration and unrecovered usage. An exact retained-call price is not complete historical coverage. |
| `src/trajectory/effort-compute.ts`, `trajectorySessionOf` | Exposes cumulative token snapshots and the latest busy/idle endpoints, not complete active-work intervals.                                                                     |
| `src/gambits/host.ts`, `GambitReply`                      | Builder reply accounting has input/output/cache-read tokens, not complete categorized call coverage or a market valuation.                                                     |
| `src/gambits/delivery/evidence.ts`, `measurement`         | Delivery token estimates and preparation wall time are diagnostic, not disjoint full-cost/active-effort components.                                                            |

The smallest safe extension must give the existing accounting owners complete,
deduplicated call/active-span coverage linked to each task and Builder input,
including failed/research/review/revision work. The collector also needs factual
initialization allocation across observed units and a supported predeclared net
bound. Incomplete categories, missing prices, absent spans or unsupported bounds
must remain null. Adding a nullable field or seeding complete fixture observations
would not supply this producer. The verification repair does not claim to close
this original production-qualification gap.

No Desktop reload, installed-plugin qualification or paid experiment was run by
this worker. Integration/Desktop validation belongs to Architect.
