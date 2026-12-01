# LZ-322 scoped fixture follow-up and archive preservation

Continues the retained `af23b448-e46f-4fb3-994c-809ce2d21c07` checkout from
`8aa5e2d459eb082b2e949e5b947675f620813a30`. No producer branch was merged,
production routing changed, private database opened, service activated or
publication performed.

## Settled runtime failures remain distinct

The latest settled runtime `bun test --timeout 120000` at `8aa5e2d4` ran
**2026-12-01 05:58:38.099–06:44:49.203 UTC** (effective command added `--dots`):
**5,011 passed, 69 failed, 6 skipped, 2 errors**, 107,731 assertions across
744 files, exit 1, not aborted, no stop cause, process cleanup settled.
Automata passed in that run; it was not thereby repaired.
The [earlier lossless 70-failure diagnostic](assembled-e59a21d0.md) remains intact.

The latest installed-package check passed its inventory/producer smoke and nine
installed upgrade tests, then failed copying to an existing archive:
`ERR_FS_CP_EEXIST` at `scripts/release-package.ts:155`. Its receipt records
installed version **0.3.0**, producers **passed**, nine upgrade tests passed with
118 assertions, and overall status **failed**. No archive from that failed
copy is claimed to have been delivered.

## Scoped repairs

| Shared cause                                                              | Repair and retained oracle                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task-read and process-recovery fixtures bypassed required startup modules | Call the existing required installer; the process fixture defers base setup and uses the existing write-lock waiter. No copied DDL or missing-table catch.                                                                                                             |
| Three read-meter fixtures inserted every positional `runner_plans` value  | Name the original ten columns explicitly; let current startup supply `wait_context`. Paging, bounded reads, lineage and checkpoint assertions remain.                                                                                                                  |
| Native route, agent/RPC inventories, plan command target and prose drift  | Assert `native-agent-selection` with its exact agent ID, five agents including Gambit Builder, all four Review integration RPC methods, a genuinely plan-level refusal command, and one unbroken guarded Bun command.                                                  |
| Takeover notices assumed historical literal session IDs                   | Assert the authoritative current plan owner, native host Architect snapshot and exact task-stream metadata; preserve reassignment, once-only notification and untouched-worker assertions. Clone through the host adapter because the fixture stores observed proxies. |
| Scope fault struck initial startup instead of the intended amendment      | Inject the crash only for amended text; require one initial and one amended keyed write, exact amended key/text once, one session/prompt/attempt and unchanged immutable scope.                                                                                        |
| The uncertainty fixture now gave conclusive native absence                | After the crash, explicitly make that attempt's worker observation unavailable. Preserve blocked/uncertain and no-replay assertions; do not force production to hold conclusively absent effects.                                                                      |
| Accepted outbox data can be coalesced into a later carrier                | Select the accepted event, follow its recorded `merged-into-notice` carrier when present, and require that carrier's `host-admitted` receipt to include the accepted outbox ID. Require its actual native message exactly once and unique IDs across all notices.      |
| Chart SSR mixed a browser-mocked Bun runtime with Vite's server renderer  | Load Solid, `renderToString` and components in one non-external Vite SSR graph. All seven SVG/empty/range/accessibility oracles are unchanged.                                                                                                                         |

### Checks and setup

The resumed shell PATH no longer included Bun. These checks explicitly used
`export PATH="/Users/tjw/.bun/bin:$PATH"`; no home configuration or SDK was
changed. Test banners reported Bun `1.4.4-canary.1 (da867c60b)`, macOS arm64.

```sh
bun test --timeout 120000 ./src/tasks/read.test.ts ./test/runner/recovery.test.ts ./src/runner/plan-paging.test.ts ./src/runner/architect-reads.test.ts ./src/runner/transition-reads.test.ts ./src/runner/runtime-task-persona.test.ts ./src/runner/runtime-worker-observation.test.ts ./src/runner/runtime-takeover.test.ts ./src/models/agent-routing.test.ts ./src/code-review/contract.test.ts ./src/runner/test-hang-guard.test.ts
```

First run: **106 passed, 5 failed**, 1,034 assertions. Those failures exposed the
scope/uncertainty/carrier distinctions above and proxy assertions in takeover.
After their cause repairs, the **same command passed all 111 tests**, 1,088
assertions. No timeout was increased and no test was skipped.

| Other exact command                                                                              | Result and conditions                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun test --timeout 120000 ./test/runner/recovery.test.ts ./src/runner/runtime-takeover.test.ts` | After the uncertainty/scope/host-snapshot repairs: 31 passed, 1 failed, 408 assertions. The remaining failure required following the recorded coalesced acceptance carrier, not accepting a missing receipt.                                                        |
| `bun test --timeout 120000 ./test/runner/recovery.test.ts`                                       | After the carrier repair: 6 passed, 0 failed, 84 assertions. The same cases also passed in the final 111-test command.                                                                                                                                              |
| `bun test --timeout 120000 ./test/models-chart/model-chart.test.ts`                              | Before changing the harness: isolated 7 passed, 51 assertions. This did not waive the broad-run failures.                                                                                                                                                           |
| `bun test --timeout 120000 ./src/session-stores.test.ts ./test/models-chart/model-chart.test.ts` | Before repair: 5 passed, 7 failed, 39 assertions, reproducing the broad-run SSR failure. After the isolated Vite SSR graph repair: 12 passed, 0 failed, 90 assertions. The browser runtime mock in `session-stores.test.ts:9` is now outside the chart's SSR graph. |

The uncertainty regression was then strengthened to compare actual native
create/prompt calls at the crash with both subsequent recoveries, not merely
effect IDs. The exact recovery-file command passed again: **6 passed, 88
assertions**. `bun check` passed after that final change (1,971 files), and
`git diff --check` passed.

Focused formatting/lint used the changed tracked TypeScript paths:

```zsh
export PATH="/Users/tjw/.bun/bin:$PATH"
changed=("${(@f)$(git diff --name-only -- '*.ts' '*.tsx')}")
bun fmt "${changed[@]}" src/implementor.md design/reviews/release-0.3.0-qualification/
bun lint --fix "${changed[@]}"
bun check
git diff --check
```

Passed: 13 TypeScript files linted, no type errors. The lint output retained
three pre-existing warnings in unchanged portions of takeover/worker-observation
tests (two `any` casts and an unused local). No suppression was added.

## Automata: demonstrated production error, not waived

The exact command was `bun test --timeout 120000 ./src/automata/panel.dom.test.ts`
for each run; conditions differed:

1. Unmodified source/harness: **3 passed, 1 failed**, 26 assertions.
2. Harness recording the actual materialize call and awaiting that call:
   **4 passed**, 29 assertions. This single pass did not establish a fix.
3. Temporary test-build identity instrumentation: **3 passed, 1 failed**,
   26 assertions. At the failed response, `started=10`, `version=11`, while all
   target identity fields still matched.
4. Final harness without that instrumentation: **3 passed, 1 failed**,
   26 assertions. The exact failed materialize input/action is included in the
   failure message.
5. Temporary dependency-change instrumentation: **3 passed, 1 failed**,
   26 assertions. It proved that the version increment was not a legitimate
   revision or server switch:

```text
artifact-invalidation:
  version: 10
  changed: [false, false, false, false, false, false]
  revision: 1
  local: true
artifact-result-dropped:
  revision: 1
  ok: false
```

The six dependencies are artifact ID, owner ID, revision, connection, binding
and local status (`artifact-actions.tsx:75-87`). A same-value reactive
notification increments `version`; `:142` then drops the failed result before
`:143` can report it. The real RPC mock was called exactly once with
`failAction=materialize`. This concrete production cause was reported to
Architect. Scope v31 then authorized this same worker's narrow owning fix;
no separate producer lane or production UI fallback was added.

Temporary Vite transforms are **not** in the candidate. The diagnostic portion of
the harness keeps bounded last-call details and the original visible-error oracle.
Mode-0600 logs remain in `.cache/automata-{identity,invalidation}-diagnostic.log`
and `.cache/automata-final-harness.log`. Neither an intermittent passing run nor
the earlier runtime pass waived this failure.

### Authorized cause repair and discriminating regression

`ArtifactActions` now compares the six current dependency values with their
previous values before incrementing its existing version counter. Real
artifact/owner/revision/connection/binding/local changes still increment it.
The existing selected-target checks and disposal invalidation remain unchanged;
no new state owner, timer or fallback was introduced.

A new deterministic regression holds a failing materialize response, replaces
the real streamed owner row by changing its display name (not its ID), waits
for the visible name update, then releases the response. Before the production
fix, the exact panel-file command failed this new case: **4 passed, 1 failed**,
31 assertions. This is not a timeout guess: the live row notification is visibly
consumed before the held response resolves.

After the cause fix, the exact same original command
`bun test --timeout 120000 ./src/automata/panel.dom.test.ts` passed:
**6 passed, 0 failed, 36 assertions**. It includes the original visible-error,
fail-closed, revision-change and stale-local-result assertions, the deterministic
same-identity error case, and an added observed local-away-and-back/disposal
regression. The latter verifies that a returned binding does not resurrect an
old error and disposal cannot launch a stale desktop action; it waits for the
RPC completion and flushes the continuation without extending a deadline.

The fixture/SSR changes are banked separately as signed commit
`cc975c9278f97298a60dcb0ddda674e4472353ad`. This Automata repair is a separate
coherent change. Its focused pass does not resolve the prior broad failures or
establish regular Desktop qualification.

Final focused checks also passed: `bun lint --fix src/automata/artifact-actions.tsx src/automata/panel.dom.test.ts`
(two files, no problems), `bun check` (1,971 files) and `git diff --check`,
after `bun fmt src/automata/artifact-actions.tsx src/automata/panel.dom.test.ts design/reviews/release-0.3.0-qualification/`.
These use the explicit Bun PATH setup above.

## Archive-output collision repaired without overwriting evidence

At **2026-12-01 07:40:04 UTC**, the existing output directory was moved intact
under a unique owned sibling:

```text
.cache/release-qualification-0.3.0-preserved-20261201.pl7dh5/
  provenance.txt
  output/
    opencode-lazers-0.3.0.tgz    83,228,195 bytes
    qualification.json             69,656 bytes
```

`provenance.txt` records original/preserved paths, move UTC, current source HEAD,
original modification times and sizes. The existing archive predates the failed
rerun; its payload manifest was read as `opencode-lazers` **0.3.0**. The retained
receipt is the later failed run, **06:44:59.638–06:45:22.546 UTC**, whose producer
smoke succeeded before the output collision. They are not conflated into a new
successful archive receipt.

The move and absence check succeeded; a subsequent helper initially exited 127
because `bun` was absent from PATH. Adding the explicit PATH above allowed
receipt/manifest inspection. Nothing was deleted or overwritten. The declared
`.cache/release-qualification-0.3.0` output is now absent for the runtime's exact
rerun. Packer `force:false,errorOnExist:true` remains unchanged. No extra repack
or unchanged whole-suite run was started.

## Remaining limits

Other production/adoption, stream retry, Gambit identity SQL, combined/planning and
managed-usage composition remain their owners' lanes. No moving main was merged.
The broad 69/2 and earlier 70/2 outcomes remain failures until actual cause
repairs and composed checks pass.

The prior audit's three advisory findings remain unsuppressed: the validated
lede layout, its small browser asset-route guard, and the native fixture's
single setup/cleanup lifetime are retained rather than refactored during this
focused repair. They are not acceptance evidence or a waiver.
Desktop/audio/private-copy/native-review/final-composed archive qualification
remains incomplete.
