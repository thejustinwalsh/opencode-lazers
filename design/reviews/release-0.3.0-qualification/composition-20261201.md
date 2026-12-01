# Composed release candidate — qualification in progress

This record continues LZ-322 without replacing its retained attempt,
`af23b448-e46f-4fb3-994c-809ce2d21c07`. Its signed commits remain in the candidate:

- `cc975c9278f97298a60dcb0ddda674e4472353ad`: scoped fixture and SSR repairs.
- `2ccee4eae75782e8b9e467fd085339e0614e8fd6`: Automata identity-invalidation fix.

## Results belong to their checked revision

| Revision    | Evidence                                                  | Outcome                                                                                                                                                                             |
| ----------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `e59a21d0`  | Original lossless assembled diagnostic                    | 5,010 passed, 70 failed, 6 skipped, 2 errors; retained in [the original inventory](assembled-e59a21d0.md).                                                                          |
| `8aa5e2d4`  | Settled runtime run, 05:58:38–06:44:49 UTC                | 5,011 passed, 69 failed, 6 skipped, 2 errors. Packaging passed its installed probes and 9 upgrade tests, then failed on an existing output archive.                                 |
| `2ccee4eae` | Subsequent settled runtime checks                         | Quality, release tests, website types, and installed packaging passed. Assembled tests: 5,049 passed, 33 failed, 6 skipped, 2 errors. Fallow: no errors, 3 advisory warnings.       |
| `1d65b7d5`  | Isolated composition of retained work and main `4a18d5fc` | Quality and website types passed. Focused composition check: 101 passed, 1 failed at `runtime-combined.test.ts:925`. Full-suite and package checks were not run after that failure. |
| `bffa98f1`  | Candidate additionally includes reviewed main `1175199ea` | Composed checks remain pending. The regular shared checkout and its user drafts were not moved or modified.                                                                         |

The first composed runner preserved complete logs and command, revision, UTC,
exit-status, and hash metadata under its isolated checkout:

```text
.cache/lz322-runner-20261201/
```

These results do not establish a passing final assembled head. The preserved
archive and failed receipt from the output collision remain separate from the
later successful installed-package result; see
[the scoped repair record](scoped-fixtures-20261201.md).

## Remaining startup regression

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

Final qualification will use the existing release packer against the exact
composed head. Previous archives and receipts remain preserved; no overwrite,
publication, service or window reload, new Desktop profile, or private-backup
execution is authorized by this record.
