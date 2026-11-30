# Changes composed repair qualification

## Status

Source composition is staged; **regular Desktop qualification is pending**.
This file is a handoff, not evidence that an unperformed walkthrough passed.
The driver selected the existing regular Desktop. No separate profile or window
reload is authorized. Runtime integration/cleanup must not be inferred from this
file's existence.

## Candidate

| Participant | Retained attempt | Source artifact |
| --- | --- | --- |
| LZ-308 reading/loading | `2436ab6f-7a7b-4956-8b59-dc2c41138b1e` | `36384b778f65b01769055c22f27b88447be6bec9` |
| LZ-309 comparison scope | `ce8dd7f0-b117-4355-968e-42058f6fd2ff` | `7e97572ea6cab239964bce7712305edc4316654b` |

The Architect composed both artifacts without textual conflicts at
`48b44d904d56f8dc6248e3b01b0837faa48748d8`, on
`integrate/changes-composed-20261129`. The adjacent integration setter retains
LZ-308's reading reset and LZ-309's validated scope selection. Subsequent review
fixes, checks, final commit and built GUI identity must be recorded below.

Independent source review confirmed LZ-308's session-and-renderer restoration and
post-render anchor retry. Its remount fixture still does not prove actual
ReviewPanel restoration. LZ-309's final repair removes the inline width override;
CSS now applies both the available-width and 22rem caps.

## Verification ledger

| Evidence | Result |
| --- | --- |
| Implementor checks on each source artifact | Reported passing; retained runtime receipts own their exact commands and outcomes |
| Composed registered Auditor review | Pending |
| Composed quality and behavior checks | Pending |
| Final source/target commit and GUI hash | Pending |
| Loaded GUI provenance in regular Desktop | Pending driver observation; a disk hash alone is insufficient |
| Regular Desktop cases below | Not run |

Happy DOM and stubbed geometry are supporting regressions, not layout or reading
position evidence. Delayed races or pool transitions count as observed only when
they actually occur; unavailable timing controls remain explicit limits.

## Driver walkthrough

Use a retained real comparison with readable source, initially LZ-308's retained
Attempt. Record task/attempt/comparison IDs, displayed mode and exact pinned
base/head. Useful files are `src/code-review/ui/panel.tsx` and
`src/code-review/ui/session.ts`. Choose actually rendered change regions rather
than assuming hidden unchanged lines are visible.

| Case | Action | Required observation |
| --- | --- | --- |
| Cold and warm source | Open a cold file, then revisit it | Loading is not numbered blank source. Record actual destination text, file header, side, line and offset after load. |
| Previous/Next | Record three change-region locations; traverse backward, forward and across files | Each click advances to the nearest appropriate region without repeating or skipping the current file. |
| Supersession | Request cold A, immediately request B; observe completion of A | B remains authoritative in content/header/selection/position. Record whether A was genuinely deferred. |
| User cancellation | Begin a genuinely deferred jump, then wheel, drag the scrollbar or use a navigation key | No late jump after the user's action. Do not claim deterministic cancellation if no deferred operation occurred. |
| Large-scroll persistence | Make one scrollbar jump beyond previously mounted rows; allow rendering without a second scroll | Capture the destination source line and offset. Close/reopen the panel on the same pin; restore that location. |
| Details remount | Record a visible source line and offset; collapse/reopen Details | The same session's fresh renderer restores the same source line and offset. |
| Reading stability | Load files above the reading location and allow metadata enrichment | Existing visible text and position remain stable; record any actual pool replacement separately. |
| Pool settlement | During an actual multi-frame pool transition, navigate; repeat with user cancellation | Assert destination text/header and measured line/offset, not only scrollTop. If no transition is observable, mark this case unproved. |
| Scope and authority | Inspect Task, Attempt, Plan and landed comparisons with distinct ranges | Scope matches the actual pinned identity; source provenance and landed target range remain distinct. No home-fallback claim during loading/error/mismatch. |
| Narrow controls | Set the Changes pane to 360px and 420px; use long integration labels, keyboard navigation and window replacement | Primary scope wraps visibly. Record selector/container bounds and overflow; selected value survives paging. Full provenance is accessible. |

Changing the pin or integration must not inherit another comparison's saved
reading anchor. Different file counts alone are not a defect.

## Observations, repairs and final judgment

Pending. Record each actual result, candidate/build identity, failure and
repair/recheck here before claiming completed Desktop qualification.
