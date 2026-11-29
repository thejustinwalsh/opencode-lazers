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

## Regular Desktop walkthrough — pending root observation

After integration, build and reload the canonical plugin in the regular OpenCode
Desktop session. Do not create a verification profile.

1. In **Tasks**, open **LZ-285** and choose the retained **Attempt / Newest**
   comparison. Confirm its 31-file inventory and record the displayed comparison.
2. Open **Changes**. Confirm each visible header belongs to its file, its controls
   respond, and the panel has no `replaceChild` / `NotFoundError` in the regular
   Desktop diagnostics.
3. Return to **Tasks**, reopen **Changes**, and repeat after the regular service
   reload used in the original report. Exercise the existing theme, split/wrap and
   selection controls; verify the same file/side/range remains selected.
4. Record the integrated commit, OpenCode version, theme, observed file count,
   actions, and any console/service errors here. Leave the observation marked pending
   until this regular Desktop walkthrough has actually run.

No regular Desktop observation or canonical reload was performed in this worker
checkout.
