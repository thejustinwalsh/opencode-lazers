# Retained Changes renderer lifecycle

## Automated reproduction and repair

`test/code-review/renderer-lifecycle/registered-retained.test.ts` creates a registered
31-file comparison, loads it through `ReviewSession`, and hands its placeholder and
populated items to the real `ReviewCodeView` adapter and installed Pierre `CodeView`
in a Happy DOM browser realm. The Vite/Solid build is one-shot; it does not start a
server.

The regression found a same-id ownership defect on the task baseline: a retained
header root kept the old comparison's content and click closure after all file IDs
were reused. The test failed with an `attempt-a` header action after switching the
comparison key to `attempt-b`. `ReviewCodeView` now takes an optional `headerKey`;
the panel supplies its `ReviewSession` identity. When that owner changes, the adapter
disposes cached Solid roots, redraws Pierre's current items and restores the reading
anchor and selection. The registered test hydrates all 31 placeholders through
Pierre's `updateItem` path, then covers virtualized redraws, repeated theme/layout/wrap
changes, mounted-header ownership and controls, same-id comparison changes,
item updates, removal/re-add, pool arrival/replacement, and dispose/reopen.

**Difference from the Desktop report:** the baseline test did not produce the reported
`NotFoundError` from `FileDiff.applyHeaderToDOM` / `replaceChild`; it reproduced stale
same-id header ownership instead. The automated test passes after the repair and
observes no DOM errors, but that does not prove the Desktop exception's cause or
replace a host reproduction.

Focused evidence:

```sh
bun test --timeout 120000 test/code-review/renderer-lifecycle/
bun test --timeout 120000 src/code-review/ui/renderer/ src/code-review/ui/reading/ test/code-review/reading-experience/
bun run build:gui
bun run verify && git diff --check
```

## Regular Desktop walkthrough — driver observation

On 2026-11-29 at 02:56 UTC, the driver exercised the canonical plugin in regular
OpenCode Desktop 2.4.1 after `bun run build` on integrated source `7f43875f1`.
The app used its current dark theme. No separate profile or service was created.

- Tasks → LZ-285 → More task actions → Open changes loaded **Attempt / Newest
  retained attempt**, with all **31 files** in the inventory and syntax-highlighted
  changes. The first visible file was `src/runner/integration/record.ts`.
- **Next change** navigated to `src/code-review/integrations/target-store.ts`.
  Forward scrolling changed the rendered line range. One-column and always-paired
  layout changes rendered successfully; the driver restored **Paired panes when
  wide**. Further forward and reverse scroll actions left the panel mounted.
- Switching to Tasks and back retained the comparison. Closing the Changes tab
  and reopening it through LZ-285's task action remounted the same 31-file
  comparison. The driver restored the Tasks **Open** filter and cleared the search.

No error overlay or `NotFoundError` / `replaceChild` message appeared during these
actions. This is an observation of visible behavior, not a console-error assertion:
the driver did not capture renderer diagnostics, switch themes, test line-selection
preservation, or repeat the original service-reload sequence in this walkthrough.
The original exception's cause therefore remains unproven.

### Remaining reproduction checks

Use the regular Desktop session and canonical plugin; do not create a verification
profile. Capture renderer diagnostics while repeating the original service-reload
sequence with LZ-285's retained comparison. Exercise theme, wrap and selection
changes; check that the selected file, side and range survive each change. Record
the actual results here rather than treating the automated ownership regression
as proof of the original exception's cause.

The worker checkout's automated reproduction and this integrated Desktop observation
are separate results. The remaining checks above do not invalidate the observed
load, navigation, layout, scroll, or remount results.
