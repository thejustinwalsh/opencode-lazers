# LZ-302 integration review: single native event subscription

Independent Auditor review of the composed candidate `2543bc145` (merge of
`main` `49d7c00b` with worker artifact `3ab92741b`, code `756853132`) in the
native worktree `opencode-lazers.worktrees/lz302-integration-review`.
Reviewed fixes: `bed021a60`, then `651838ab9` (paced-retry fairness, on the
composition with `main` `99dfed2bb`, parent head `b8a9acc81`). Host contract: OpenCode 2.4.1
`6f0514052a3c859894ad01bb14cc14dda1e44b96` per
`design/reviews/native-event-subscriptions-20261128.md`.

## Findings and repairs

All four source concerns were reproduced as failing tests on `2543bc145`
before any code change (`src/core/native-events/hub-lifetime.test.ts`),
except where noted.

| #   | Concern                                             | Counterexample on `2543bc145`                                                                                                                                                                                                                                                                                                                                                             | Cause                                                                                                                                                                                          | Repair (`bed021a60`)                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Unowned retry fibers                                | 5 always-failing members joined 100 ms apart: **10** attempts in a 2 s window after the pauses (bound 3). After the final leave a retired host context stays reachable (WeakRef + `Bun.gc`) until the 1 s sleep ends.                                                                                                                                                                     | Every slow-path `finish` forked an independent `Effect.sleep(1000)`; a join-triggered attach during the pause left the old fiber alive, so chains multiplied. Final leave did not cancel them. | The hub owns one `retry` handle. `attach` and the final leave interrupt it; the retry clears itself before attaching.                                                                                                                                                                                                                                                                                                    |
| 2   | `deliveredSinceAttach` is not evidence of health    | Two providers each `Stream.make(uniqueEvent)` then end (or fail): **10169** subscriptions in 100 ms.                                                                                                                                                                                                                                                                                      | Fast handover keyed on "the dead stream carried a new event"; two such providers ping-pong at full speed.                                                                                      | Fast handover only to the newest member whose own stream **never died** (`Member.died`); a died context is retried only by the paced retry. Immediate attempts are bounded by members that ever joined. `deliveredSinceAttach` removed.                                                                                                                                                                                  |
| 3   | Callback re-entrancy                                | (a) An `attached` callback that removes another listener: the removed listener still got `attached` (**1**, expected 0). (b) A `gap` callback that joins a member: passed on `2543bc145` only because that join reset `deliveredSinceAttach`; with repair 2 it would open a **second** live stream (ablation: live = 2).                                                                  | `each` iterated a snapshot without re-checking membership; `finish` attached a survivor even if a callback had already attached one.                                                           | `each` skips members that left mid-loop; `finish` returns if a gap callback already set an owner or emptied the hub. An `attached` callback that retires the owner is handled by `leave` interrupting the owner's own fiber (verified; an extra ownership guard was ablated and found redundant, so not added).                                                                                                          |
| 4   | Type-order test used one type                       | New test with two types joined in both orders: one hub, one subscription, `subscribe` receives the first joiner's type list once, both listeners hear `e1, e2` in order. Passed on `2543bc145` (coverage gap, not a defect).                                                                                                                                                              | —                                                                                                                                                                                              | Test only; no API change.                                                                                                                                                                                                                                                                                                                                                                                                |
| 5   | Paced retry starves an older provider that recovers | Raised by the parent from source after `bed021a60`; reproduced here as 4 failing tests on `b8a9acc81` (code as of `bed021a60`): older A dies (`failed` or `ended`) for its first 1–2 subscriptions, then serves a live queue; 1 or 2 newer providers always die. After every member has died once, A is never retried, never becomes owner, and an event it would carry is not delivered. | `pace()` always attached `newest(hub)`, so the newest always-failing member was retried forever.                                                                                               | `651838ab9`: `pace(hub, last)` records the member that just died; the retry attaches `nextAfter(hub, last)`, the next member in newest-first order, wrapping to the newest (the newest if `last` left). Same single owned timer and member map; one attempt per pause. Ablation: "newest except the one that just died" passes the 2-provider tests but fails both 3-provider tests (it only alternates the two newest). |

Index diagnostics comment (`src/index.ts`, heap sampler context) still named
the removed mode/`singleSourceEvents` evidence; it now lists the current
`nativeEventSubscriptions()` fields. Comment only.

`src/progress/native.test.ts`: the removed location-scoped test is the
authorized counterfactual removal; server-wide fan-out ("each event is
recorded once"), owner-leave handover, copy-leave delivery and failed-stream
gap marking (once per assignment, then events flow) remain asserted. No
weakening found.

## Driver probe

Source: `opencode-lazers/.cache/driver/030-event-hub-handoff.test.ts`
(unedited). Owned copy: `.cache/lz302-probe/030-event-hub-handoff.probe.test.ts`
in this worktree (git-ignored), import retargeted to `../../src/core/event-hub.ts`,
plus an `ended` (`Stream.empty`) variant beside `failed` (`Stream.fail`).
Assertion unchanged: subscriptions within 40 ms ≤ provider count.

| Code                                         | failed ×1 | failed ×2 | ended ×1 | ended ×2 |
| -------------------------------------------- | --------- | --------- | -------- | -------- |
| `2543bc145` (worker fix)                     | 1         | 1         | 1        | 1        |
| `bed021a60` (review fix)                     | 1         | 2         | 1        | 2        |
| `651838ab9` (retry fairness, on `99dfed2bb`) | 1         | 2         | 1        | 2        |

The second provider in `bed021a60` is a never-died survivor, so it takes over
at once instead of after 1 s; both remain within the probe bound. Earlier
driver measurements of the unfixed candidate (1937; later 1589/7968) are the
driver's and the worker's, not re-run here.

## Checks on `651838ab9` (composition with `main` `99dfed2bb`)

- Red first: the 4 tests `paced retry reaches an older recovered provider among {2,3} ({failed,ended})` failed on `b8a9acc81` and pass after the fix.
- `bun run verify`, `git diff --check`: pass.
- `bun test --timeout 120000 src/core/native-events/ src/core/event-hub.test.ts src/host-sessions/lifetime/ test/radar-host-sessions/` + owned probe: 37 pass, 0 fail.
- `bun test --timeout 120000 src/projects/ test/projects-settings/ src/streams/`: 287 pass, 0 fail.
- `bun test --timeout 120000 src/core/ src/host-sessions/fold.test.ts src/transcript-meta/fold.test.ts src/progress/native.test.ts`: 116 pass, 0 fail.
- `bun test --timeout 120000 src/host-sessions/lifetime/ test/radar-host-sessions/`: 4 pass, 0 fail.
- `bun run build:server`, `bun run build:gui`: exit 0.
- `lz-fallow-audit` on `src/core/event-hub.ts` and the lifetime test vs `99dfed2bb`: clean, 0 findings.

## Earlier checks (on `bed021a60`, before the `99dfed2bb` composition)

- `bun run verify`: pass (fmt, lint --fix, source checks, no type errors).
- `git diff --check`: clean.
- `bun test --timeout 120000 src/core/event-hub.test.ts src/core/native-events/ src/host-sessions/lifetime/ test/radar-host-sessions/` + owned probe: 33 pass, 0 fail.
- `bun test --timeout 120000 src/core/ src/host-sessions/fold.test.ts src/transcript-meta/fold.test.ts src/progress/native.test.ts src/streams/sources/trajectory.test.ts`: 121 pass, 0 fail (46 s). `load-busy.test.ts`/`reload.test.ts` log `LAZERS host session fold failed … ctx.session.list` WARN lines from their fakes; those tests pass and the line is not from the hub. Not compared against a baseline run, so not labelled pre-existing.
- `bun run build:server`, `bun run build:gui`: pass.
- `lz-fallow-audit` on the changed files vs `49d7c00b`: clean, 0 findings.

## Audits

- Worker baseline `11199818-9f1e-4525-ae20-009fdd092d9b` and follow-up
  `2de87c0d-2662-4a9b-a56d-660fdad9b227` (see `../native-event-simplification/notes.md`).
- Review inspection `67784eb4-a152-4584-b3f1-6cd286689c2f` on this worktree
  (`bed021a60`): `src/core/event-hub.ts` has no complexity findings (cyclomatic
  64, cognitive 39, 27 functions, 291 lines; `joinNativeEvents` 65 lines,
  large-function notice as before). Dead code 23, duplication groups 4,
  architecture 5, feature-flag notices 3 — unchanged from the worker runs. The
  health finding count (4852 vs 4743) includes `main`'s other integrated work
  and is not a comparison of this change. Not an acceptance gate.

## Limits

- Fixture results only. No live service, Desktop reload or CPU measurement was
  performed in this review; live subscription counts after the change remain
  unobserved.
- Once every member's own stream has died at least once, the next failure
  waits the 1 s pause, and a recovered member is reached within one pause per
  member ahead of it in the cycle (n members: at most n pauses). A newer
  generation joins never-died and hands over at once.
- Retry fiber retention after the final leave is now released at once
  (WeakRef test); member `fiber` handles of members that stay joined still
  reference finished fibers, which is bounded by membership.
