# Changes reading-experience pass

Authorized 2026-11-28: “Go ahead with changes pass.”

## Delivery graph

```text
LZ-291 structural/navigation + Changes naming repair
  ├─ LZ-297 reading presentation: host themes, structural emphasis, importance order
  └─ LZ-289 pinned symbols/sections
       └─ LZ-290 real semantic + existing landed/discussion consumers
             ↑ reading presentation and discussion producer

Native Settings producers → LZ-296 feature-PR homes/branch comparison
                                 └─ LZ-298 progressing Plan/PR UI consumer
                                      ↑ LZ-290
```

The presentation task needs LZ-291's genuine structural/native renderer path,
not Settings, discussions, symbols or PR-home completion. It can run alongside
the symbol producer after the current UI repair integrates. LZ-290 consumes real
symbols once LZ-289 integrates, preserving its existing target/discussion
obligations. Only the new progressing Plan/PR consumer needs LZ-296.
Serialize UI writers in this order; preserve current workers. All native
implementation/review uses OpenAI Luna Max within configured applicable capacity
ceilings; this project's current limit remains three until changed.
External Opus remains reserved for Settings UI.

LZ-297 and LZ-289 are isolated and have no dependency on each other. Their
presentation versus symbol-producer scopes are disjoint, so they may execute
concurrently after the baseline integrates, subject to total capacity and real
reservations from other writers. LZ-289 still shares registry/schema/usage paths
with the current discussion producer; preserve those same-target conflict rules
rather than inventing a dependency on presentation or overriding reservations.
LZ-296 extends conflict domains for independent feature homes while preserving
this legacy trunk scheduling policy. A task's current blocker is an observed
runtime fact, not a blanket serial-workflow rule.

## Reading presentation

Tracked by **LZ-297**. Runtime task/plan records own dispatch state and receipts.

Follow actual OpenCode theme tokens, including switching between two themes
of the same mode as well as light/dark, surfaces, syntax, selection, font and
readable contrast. Reuse `hostSyntaxTheme`, `bridgeStyle` and `reviewShadowCSS`
in `src/code-review/ui/renderer/theme.ts`; these already implement a host-token
bridge and Oaink-derived context muting. Repair demonstrated gaps rather than
replacing the theme or adding another palette.

Genuine Difftastic analysis must reach Pierre with the exact pinned comparison,
source/side/object identity. Changed tokens stay prominent while unchanged
structural context recedes slightly without losing syntax hue/readability.
Line-engine, unavailable and unsupported fallbacks stay honest and readable:
`toLineDiff` intentionally does not claim structural muting. Created/deleted
files must not appear entirely unchanged or receive fabricated token marks.
The dirty Oaink reference
`/Users/tjw/Developer/oaink/packages/webviews/diff/pierre-theme.ts` is read-only.

Order the actual rendered file sequence and next/previous-change traversal by
review importance, not only a sidebar. Use deterministic, inspectable source
facts with a compact understandable rationale (for example conflicted files,
behavior/configuration changes versus generated/lock-only content). Do not
claim language-service reachability, risk certainty or symbol facts not supplied
by a real producer. Stable path tie-breaks are useful, path-only ordering is not
the outcome. Available inventory/structural evidence must suffice without
eagerly parsing/downloading every file or waiting for LZ-289.

Keep comparison/source/file IDs, selected side/range, links and loaded state.
Paging, later analysis and a changing ranking must not silently select another
file or move the reader's source anchor. Navigation, visual sequence and
nearby-loading neighborhoods must share the same order, with bounded work.
Keep additions in focused presentation modules instead of growing the panel.

### Relocated evidence

Main `e7d30f014` still has path sorting in `ui/model/files.ts:93-119`;
`ui/session.ts:189-193` publishes both files and Pierre items, and `near()` uses
that same file sequence. The LZ-291 candidate `08f9f2843` adds validated
`transport.analysis` at `ui/transport.ts:214`, structural/fallback tracking in
`ui/session.ts`, and host mode/font at `ui/panel.tsx:956-958`. Its naming repair
is still owned by that worker; use the integrated successor, not this stale
candidate. `renderer/code-view.tsx` applies the fallback attribute and themed
shadow rules. `renderer/structural.ts:39-108` distinguishes genuine structural
conversion from the line fallback.

### Focused acceptance

Use the real registered structural RPC/store with pinned fixture sources, not
a fabricated `FileAnalysis` alone, to drive the retained session and Pierre
render path. Prove changed token ranges/context distinctions, false-identity
rejection and readable degradation. Verify themes in rendered shadow roots,
not just CSS-string snapshots.

Use a mixed fixture whose alphabetical order differs from expected review
importance. Assert file list, Pierre item IDs, next/previous-change traversal
and prefetch order agree, explain the evidence, then page/add analysis and
verify the selected path/side/range and source anchor remain stable. Include
binary, renamed, added/deleted, generated/lock and unavailable sources.

Run `bun run verify`, `bun test src/code-review/ui/
test/code-review/reading-experience/ src/tasks/links.test.ts`,
`bun run build:gui`, `bun run build:server`, and `git diff --check`.

## Populated semantic consumers

Reuse LZ-289 for the versioned pinned TypeScript/TSX/JavaScript/Rust/Python
symbol/section producer. LZ-290 renders actual populated symbol names, kinds,
signature/body/format-only classifications and changed/outside sections where
the producer supports those facts, with correct side-specific source navigation.
No placeholder badges, empty semantic panels, guessed symbols or structural
token counts relabeled as declaration semantics.

LZ-290 retains all original existing landed-target/discussion/stored-reopen/
correction-navigation requirements. It follows the presentation task plus its
real discussion and symbol producers, not Settings or LZ-296. Test actual
registered symbol/section reads and rendered content for supported languages;
unsupported/parse-error/missing data remains explicit readable file fallback.
Reuse the presentation order and preserve selection through section geometry
changes. Consumers must not introduce their own parser or competing theme/order
implementation.

## Progressing Plan/PR consumer

Tracked by **LZ-298**, after LZ-296 and LZ-290 integration.

This separate follow-up consumes LZ-296 after LZ-290, rather than making its
backend/Settings prerequisites hold the reading improvements.

Use LZ-296's implemented native association and comparison contract for compact
PR/branch identity and a working link. Task scope remains task-specific; full
Plan/PR scope shows the complete actual selected feature-branch range while the
plan progresses, including Architect resolutions, without requiring a combined
artifact. Distinguish local branch and remote published observations and
worker-only unmerged work. Reuse one target authority and guarded reconciliation
controls; preserve native metadata, pinned identities, old links and selections.
No copied per-task/session PR store or guessed main. This moves only the newly
clarified progressing-plan/home consumer from LZ-290, not its original existing
landed-target/PR navigation requirements.

Run real-native registered consumer tests with a progressing no-artifact plan,
task A landed, B worker-only, an Architect resolution and changed PR/base/head
observations. Assert exact task versus plan ranges, identity/link provenance and
old pinned reopen. Run project quality, focused consumer/native tests and both
builds.

## Continuous plan identity and landed-head discovery

Authorized 2026-11-29 as one linked consumer follow-up to LZ-298 and its
LZ-296 target producer. LZ-298 remains integrated at `c07261222`; this work does
not reopen its acceptance, integration or cleanup.

Tracked by **LZ-306** (`f2f04293-5fcd-452c-bb74-18471f5fd4a4`), plan
`ee1e4c0d-38f9-423a-ad64-a870c78f0bb0`, with an explicit same-goal correction
link to LZ-298. The plan has no new prerequisite on LZ-304 or the Settings work.

Expose the existing registered plan/PR target before the first task lands,
including when the selected branch range is empty. Read the same target
authority through registered contracts; do not infer metadata from landing
rows, fabricate an integration, guess a branch or add a workspace registry.
Preserve project/task/plan/target authorization and pinned source identity.

Make later proven landed-head choices reachable automatically through bounded,
paginated streaming data, without pressing **More integrations** or **Load
more**. Cover discovery of the reviewed baseline when it is beyond the first
page, keyboard and pointer navigation to later choices, and incoming landings.
Keep database reads and retained GUI windows bounded rather than draining all
history into arrays. Existing server progression validation remains authoritative:
the baseline is reviewed; an unreviewed head must be a proven later landing on
the same target. Preserve reviewed snapshots and honest worker-only fallbacks.

Keep producer contracts, their Changes consumers and tests in one feature slice.
Use the existing integration-target store, stream sources and lifecycle-safe
window helpers. Test actual registered reads and assembled UI behavior for a
zero-landing target and several pages of integrations, including live updates,
stale responses, context switches, cancellation and disposal. Preserve existing
source pins, optional-field persistence and stream-retirement fixes.

This follow-up is required by the complete 0.3.0 consumer goal, not by LZ-298's
already-completed landing. It can run independently of LZ-304 in an isolated
worktree with disjoint edit scope; keep LZ-304 and the Settings/review roadmap
unchanged. Root retains regular Desktop qualification. No new profile, automatic
window reload or publication.

## Combined regular Desktop verification

Architect owns candidate review, composition, runtime integration and native
non-forced cleanup. Integrate independently useful returned work promptly.
Coordinate the driver to reload the integrated regular Desktop bundle; no
isolated verification profile and no human-evidence gate.

Exercise narrow and wide widths, actual same-mode and light/dark host theme
switches, real Difftastic changed tokens versus unchanged context, importance
ordering and next/previous navigation, selection/source-anchor persistence,
fallbacks and populated semantic results. Record which integrated commit and
actual host states were observed. Use native product-probe/review workers within
capacity; unexercised Desktop behavior remains unproven, not an acceptance claim.
