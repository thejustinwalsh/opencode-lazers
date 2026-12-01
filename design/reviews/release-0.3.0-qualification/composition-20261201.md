# Composed release candidate — qualification in progress

This record continues LZ-322 without replacing its retained attempt,
`af23b448-e46f-4fb3-994c-809ce2d21c07`. Its signed commits remain in the candidate:

- `cc975c9278f97298a60dcb0ddda674e4472353ad`: scoped fixture and SSR repairs.
- `2ccee4eae75782e8b9e467fd085339e0614e8fd6`: Automata identity-invalidation fix.

## Results belong to their checked revision

| Revision    | Evidence                                                   | Outcome                                                                                                                                                                                                              |
| ----------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `e59a21d0`  | Original lossless assembled diagnostic                     | 5,010 passed, 70 failed, 6 skipped, 2 errors; retained in [the original inventory](assembled-e59a21d0.md).                                                                                                           |
| `8aa5e2d4`  | Settled runtime run, 05:58:38–06:44:49 UTC                 | 5,011 passed, 69 failed, 6 skipped, 2 errors. Packaging passed its installed probes and 9 upgrade tests, then failed on an existing output archive.                                                                  |
| `2ccee4eae` | Subsequent settled runtime checks                          | Quality, release tests, website types, and installed packaging passed. Assembled tests: 5,049 passed, 33 failed, 6 skipped, 2 errors. Fallow: no errors, 3 advisory warnings.                                        |
| `1d65b7d5`  | Isolated composition of retained work and main `4a18d5fc`  | Quality and website types passed. Focused composition check: 101 passed, 1 failed at `runtime-combined.test.ts:925`. Full-suite and package checks were not run after that failure.                                  |
| `bffa98f1`  | Candidate additionally includes reviewed main `1175199ea`  | Composed checks remain pending. The regular shared checkout and its user drafts were not moved or modified.                                                                                                          |
| `6953b43b`  | Uncancelled assembled run, 16:19:38–16:55:24 UTC           | 5,197 passed, 10 failed, 6 skipped; exit 1, no signal or unhandled Bun error. Quality, 35 release tests, website types, installed producer probes and 11 installed upgrade tests passed separately at this revision. |
| `fcb02fe3`  | Isolated main-through-`c19d22cfc` composition              | Quality, 171 focused tests and isolated server build passed. This is not final runtime acceptance.                                                                                                                   |
| `ea4a66ea`  | Adds final LZ-350 review and main's reviewed LZ-352 result | Quality, 126 focused tests and isolated server build passed.                                                                                                                                                         |
| `d1ded49d`  | Reviewed LZ-350–354 plus compatible main                   | Quality, 542 focused tests, website types and isolated GUI/server builds passed; no skips or unhandled errors. ERROR-level output was the asserted diagnostic positive control.                                      |
| `62ef8593`  | Adds exact reviewed LZ-355 final `9713dc5c`                | All six repairs are composed. Fresh retained-attempt task and combined release qualification remain pending.                                                                                                         |

The first composed runner preserved complete logs and command, revision, UTC,
exit-status, and hash metadata under its isolated checkout:

```text
.cache/lz322-runner-20261201/
```

These results do not establish a passing final assembled head. The preserved
archive and failed receipt from the output collision remain separate from the
later successful installed-package result; see
[the scoped repair record](scoped-fixtures-20261201.md).

## Resolved startup regression

The failure at `runtime-combined.test.ts:925` requires two attempts before a lost
worktree response has been reconciled. That initial count depends on admission
order: an already-admitted sibling may have an attempt, while an unadmitted
sibling must wait until the plan returns to running.

The required recovery result is independent of that order: the original worktree
effect settles, both tasks receive exactly one attempt and prompt, and both
eventually finish. Release coordination independently checked both response-loss
variants on a scratch copy of `1175199ea`: 54 assertions passed when the initial
check required an existing attempt and the exact count of two followed settled
reopening. This is reported scratch evidence, not a committed candidate result.
LZ-343 owns the focused assertion correction; no scheduler change is required.

LZ-343 has since integrated through native review
`c8259b61-bd00-47e0-8965-ea0e346a0c0c`. Final commit `98a312259` adds a
capacity-controlled queued-sibling case; its focused checks passed 3 tests and
the complete file passed 26. The final test covers both response-loss variants
and the unrelated-hold control without changing scheduler behavior.

## Reported live observations

Release coordination reported these completed observations on 2026-12-01:

- Regular Desktop Dashboard smoke, including Tasks navigation to Trajectory and
  Changes.
- Both current Chrome geometry checks outside the shell sandbox.
- Existing clean-install packaging smoke on main.

The subsequent release walkthrough also confirmed Settings usage-ring
persistence and LZ-298's **Open changes → Plan** displaying a base and head.
Release coordination reports that audio qualification already passed; no new
audio execution was requested for this continuation.

These observations establish the reported cases, not the loaded identity or
behavior of this final composed archive. The audio result is attributed to the
existing walkthrough, not to a new playback or invented transcript. These
observations do not establish private-copy preservation or every retained panel
workflow.

## Runtime qualification and release boundaries

LZ-342 extends existing descendant adoption to bind an explicit isolated native
candidate checkout. Existing home-based adoption requires the recorded home to
be clean; the shared home contains user drafts. The extension must preserve those
drafts, the original attempt, candidate-change fencing, fresh task and combined
checks, and native managed review before landing.

LZ-342 has integrated into `qualification/lz322-composed-20261201` through native
review `9731836e-ebc8-48b8-bfe9-20ea44af2e69`. The reviewed final commit is
`2d13a2978`: 49 adoption tests, 56 integration tests, and quality checks passed.
Those integration checks include the repaired cancellation fixture, which now
drives ordinary plan settlement before requiring the exact terminal state.
The original failure also reproduced on the unchanged pre-feature baseline;
it was not waived as inherited. Registered native checkout paths remain
authoritative, including older returned locations.

The first actual LZ-322 adoption call then exposed a startup migration gap:
`no such column: a.candidate_index`. The new column installers existed, but
runner generation remained 23, so an existing generation-23 database skipped
them. No adoption was accepted and no manual database repair was performed.

Direct registered Auditor commit `f03e848bd` advances the runner generation to 24. Its populated generation-23 fixture was produced by the actual committed
pre-change installer at `1d65b7d5`, not by rewinding the new schema. The new
regressions prove column defaults, retained row and fingerprint preservation,
repeat startup, and transaction rollback/retry. Quality and 60 upgrade/adoption
tests passed. Architect reviewed the owning installer, fixture provenance, and
test assertions before composing the repair.

The candidate also includes main's `/lz-setup` commit `08aa4e57f` and review
evidence commit `9bbdf2665`. Release coordination reported 57 focused tests,
quality, and GUI bundle verification for the setup command, and observed the
composer command opening **LZ · Set up LAZERS** with its Architect working in
regular Desktop. These are attributed producer and walkthrough observations;
the new composed head still requires its own release checks.

## Latest assembled failures and reviewed repairs

The complete `6953b43b` run is preserved under
`.cache/lz322-assembled-6953/`, including lossless stdout/stderr, UTC/exit
metadata and the complete failure inventory. Its ten assertions were not waived.
Two unrelated application-error logs were traced to incomplete startup fixtures,
not counted as extra failed tests.

| Task   | Reviewed final                                            | Result                                                                                                                                                                                                                                                                                                                       |
| ------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LZ-350 | `d8ca3d62`, review `f1a19866-db02-4aa2-91c5-6a80eee601d0` | Restores investigation and explicit retry/reuse guidance without removing isolated adoption; 21 guidance tests and 97 supplemental recovery/adoption/upgrade/setup tests passed.                                                                                                                                             |
| LZ-351 | `013fbf93`, review `5933ecf5-ab5e-4450-a7f2-e47e7f1553a1` | Connects validated activity to Trajectory, preserving holds/attention and takeover identity. Fixes cross-plan placement and failed-refresh fallback; 121 focused tests include delayed owner/task and attempt/session counterexamples.                                                                                       |
| LZ-352 | `a27f686c`, review `585acd47-6752-4eec-8d85-aca17232dd43` | Clears retired event-member references; both final files match accepted `15819c30`. All 31 lifetime/handover tests passed; the pre-fix retained-disposer negative control failed at context collection.                                                                                                                      |
| LZ-353 | `f660eb40`, review `22158db2-f7ef-4282-b96f-084dc2f42e18` | Preserves initial/warm/cold routing distinctions and restores review cadence after recipient changes. All 198 routing tests and six pinned native scenarios passed. Native admission, exact-message retirement and unrelated-input delivery are exercised; restoring the old implementation fails the new native regression. |
| LZ-354 | `7887510d`, review `8ab0c2f9-6e3c-4f8a-936f-299900695d6c` | Completes success-path startup fixtures. Actual Effect diagnostics, including stderr, have positive controls; native fakes are fixture-scoped with unrelated-call sentinels. All 26 startup/upgrade/control tests passed on its merged head.                                                                                 |
| LZ-355 | `9713dc5c`, review `5c32e59c-e805-46df-b013-21745c174e20` | Removes environment-sensitive probe caches, preserves bare-npm PATH semantics and handles broken interpreter launches. Declared checks passed 36 tests with three explicit npm skips; separate required-toolchain variants each passed all 39 without skips.                                                                 |

LZ-355's managed required variant used Bun 1.4.4-canary.1 and existing NVM
Node 24.18.0/npm 11.16.0. Release coordination also independently reported
39/39 at the exact reviewed revision with Homebrew Node 26.7.0/npm 11.19.0,
Cargo 1.98.1, `LAZERS_REQUIRE_TOOLCHAINS=1`, `npm_config_offline=true`,
`CARGO_NET_OFFLINE=true`, and the existing npm cache. Neither variant erases
the earlier full-suite skips or establishes a new full-suite result.

The earlier installed archive at `6953b43b` remains distinct:
83,363,089 bytes, SHA-256
`d6ff13c26bc6b1e6e22ae3d9a592571848c58e900b0d1b0a5a9c909d19f8e146`.
Its 11 installed upgrade tests and producer probes passed. Lossless package logs
remain at `.cache/lz322-installed-6953/05-package-release.*`; the archive
`opencode-lazers-0.3.0.tgz` and receipt `qualification.json` remain under
`.cache/release-qualification-0.3.0/`. These paths and hashes were verified;
this is not the final composed archive.

The integrated `d1ded49d` check is preserved under
`.cache/lz322-integrated-d1/`. Its GUI/server hashes are respectively
`5669db27b418efe30af7fa7fe10eae21a69da7dbaa79647cd229da51ee888efe`
and `ce10958dc563946bd7f1b18c31b843b59f8fb69777ce898514a585944ca9128c`.
These were isolated builds, not canonical activation or a live walkthrough.

## Compatible source and remaining qualification

The composition preserves main through `c19d22cfc`, including coherent
handoff guidance, and the reviewed source-only LZ-352 landing `a27f686c`.
Runner generation 24 and registered `candidateWorkspace` adoption remain.
An older generation-23 bundle cannot reopen the activated generation-24
working set; keep a compatible bundle rather than rolling back the database.
The `fcb02fe3`, `ea4a66ea` and `d1ded49d` checks built isolated bundles only;
those runs did not activate them or restart the service/window. They do not
establish a live build of this final composition.

All observed assembled failure families now have reviewed producer repairs.
That does not establish a passing complete suite at the new composition.
The original LZ-322 attempt and its `2ccee4eae` artifact remain the inputs to
fresh descendant qualification; no replacement release worker is required.
The final loaded-build observations and managed release review also remain
distinct from focused tests and the attributed earlier walkthrough.

Upgrade-preservation acceptance uses genuine prior-release and populated owned
fixtures. Private backup execution is not authorized; it is neither performed
nor added as a new release gate by this record.

Final qualification will use the existing release packer against the exact
composed head. Previous archives and receipts remain preserved; no overwrite,
publication, service or window reload, new Desktop profile, or private-backup
execution is authorized by this record.
