# Changes desktop audit and repair

Source: [regular Desktop reproduction](../../design/reviews/changes-desktop-audit-20261129.md).
This is the user's remaining Changes work, not a replacement for integrated LZ-306.

## Audit first

Use the registered Auditor to trace the full loading, virtualization, navigation, source-identity
and Pierre adapter paths before choosing repairs. Produce a source-attached audit grouping causes,
demonstrated failures, working controls, uncertainties, reusable tests and coherent correction
boundaries. Read the actual pinned Pierre fork, not an assumed upstream API.

Include inventory paging; near/ensure and item replacement; measurements and worker-pool changes;
reading anchors; explicit jumps and next/previous traversal; comparison changes, remounts, errors,
retries and in-flight disposal. Establish source/target/fallback identities before interpreting file
counts. The audit itself does not change production behavior or the active plugin.

## Corrections from findings

After reviewing the audit, store and review the grounded correction plan. Keep tightly coupled
loading/navigation/measurement behavior with its tests; split only independently useful outcomes.
Reuse existing work, registered authorities, pinned comparisons and working forward/reverse scroll.
Do not add speculative controls, assume awaiting alone fixes jumps, or infer a bad comparison from
differing file counts.

Required outcomes:

- Loading is visibly loading, never fake numbered source content.
- A file/change jump reaches the intended loaded content and correct scroll position, including
  cold loading and races with item updates; passive updates retain the reader's position.
- Source/scope information is concise, fits narrow panes and identifies the actual comparison and
  any fallback without inventing target metadata.

## Verification and integration

Regressions must assert actual rendered content and reading/scroll position, not only callbacks.
Cover cold/warm bodies, rapid forward/reverse file crossings, jumps, next/previous changes,
unchanged-region expansion, comparison switches, remount, details, narrow layout and disposal.
Reuse existing renderer tests and state their layout limitations.

After reviewed corrections integrate, validate the repaired behavior in the regular Desktop with
Computer Use and record observations. No nonexistent screenshot artifacts may be cited.

## Coordination

Preserve LZ-293's existing-source activation window and fixture work. No participant may replace
Root `dist`, change its plugin configuration, reload the service or Desktop, or operate the regular
window during that probe. Isolated audit/check work may proceed without such activation.
Coordinate any shared implementation paths through existing runtime scopes. Keep unrelated
roadmap work and the already integrated LZ-306 result intact.

## Reviewed corrections

Audit: [LZ-307 source audit](../../design/reviews/changes-desktop-source-audit-20261129/README.md),
integrated at `2a22c312`. Independent probe runs reproduced the pending-jump overwrite,
reading-offset drift, explicit-load cancellation and wrong previous-change selection.
The probes use stubbed geometry; they do not establish Desktop layout correctness.

### Reading position and navigation

Use Pierre's own layout anchoring for in-place updates instead of restoring stale pixels.
Keep explicit file/range/change navigation authoritative through concurrent updates and pool
replacement; let newer navigation or user scrolling supersede it. Unify the current-file
calculation with the saved reading anchor, restore the actual reading position on remount,
and visit the nearest previous change with side-aware ordering.

Prefer the existing adapter's public API; no vendor fork change is planned. A proven public-API
gap should be reported for scope review, not patched with private-field access.

### Load ownership and honest progressive content

Separate explicitly requested loads from speculative neighborhood loads. Neighborhood cancellation
must not cancel a current explicit request. Dispose, comparison changes and newer navigation must
still prevent stale publication. Waiting/loading must never impersonate numbered source.
Publish verified source text before optional analysis/sections finish, then enrich it without
losing the reader.

Retain the existing full-inventory/Live base-resolution barrier in this correction: a partial
inventory must not turn an unresolved base into an absent file. Expose loading honestly rather
than changing that source-identity contract. Preserve bounded prefetch and source-window reads.

### Concise comparison scope

Name the actual pinned comparison range and mode, including the plan-home fallback when no
registered target exists. Keep integration choices short and distinguishable; omit missing
optional metadata and expose complete provenance outside clipped option text. Scope information
must fit narrow panes without inventing target metadata or changing comparison/file-count rules.

### Combined validation

Keep regressions with their owning feature. Compose all three changes, run quality/policy checks,
the reading/renderer/session/loading and scope/consumer suites, and the GUI build in isolation.
After coordinated activation, validate cold/warm source, rapid file jumps with concurrent loads,
next/previous changes, expansion, passive updates, comparison switches/remounts, details/list
toggle and 360/420 px scope presentation in regular Desktop. Record visible text and actual
scroll/line positions. No additional Desktop window reload is authorized; coordinate the supported
GUI update and any service reload with Root's committed tool-recovery repair and LZ-293.
