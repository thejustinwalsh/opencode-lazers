---
name: opencode-rune
description: Build or port Native OpenCode Desktop plugin screens using the Rune host and Psychoscript, including native UI composition, scoped server RPC, and live verification.
---

# OpenCode Rune

Rune is the Rust host. Desktop extensions are CommonJS Psychoscript with a `plugin.toml` and a window entry (usually `init.js`). Keep the LAZERS server plugin on its existing OpenCode SDK. Use the installed host's generated `opencode.d.ts` and matching plugin contract for node props, tokens and services. Check the Desktop docs even when current CLI plugins also use Psychoscript. Their manifests and runtime APIs serve different extension surfaces.

- [Writing a Desktop plugin](https://github.com/anomalyco/opencode/blob/dev/packages/desktop/crates/opencode-plugin-spec/docs/writing-a-plugin.md)
- [Generated Desktop API](https://github.com/anomalyco/opencode/blob/dev/packages/desktop/plugins/opencode.d.ts)
- [LAZERS Project Verification](../../../desktop/rune/init.js)

## Compose the screen

Register a native contribution with `defineWindow`, and compose with `@opencode/ui`. Adopt the host's semantic colors, controls and page scroll. Make the saved result and next action easy to find. Use stable keys for rows and fields and allow command text and feedback to wrap. Check narrow and light layouts in the host. Let action rows wrap and use shrinkable text. Compare any viewport warning with a minimal contribution under the same Settings wrapper before compensating in plugin code. Use `I18n.Date` for recorded timestamps in the user's local time. Use host-owned `CreateEditor` handles for the life of each field and keep the active draft when a save is refused. For repeated command rows, reuse editor handles without tying identity to the visible row number. The Verification pilot uses a check form for everyday edits and a separate JSON field for advanced settings.

Use `view.Memo` with versions for the values the subtree reads. Native fields observe their editor handles. If a rendered label or control reads text, selection or focus from an editor, include its version where that value affects the tree. Run network work in an action, a signal, or deferred initialization. Fire redraw signals on visible changes after updating the state. Use `BindHotState` to carry plain draft data and disclosure state across a code swap. Rebind the live server, checkout and native tab before restoring an edit. Read fresh server data and fence stale replies with the VM's disposal signal. Keep requests, editor handles, and write progress owned by the active VM.

## Bind project and server

Use the server key and checkout directory together for `Server.RpcAsync`. Unwrap its JSON response's `output` and handle transport errors separately from a typed application refusal. Opening Settings can temporarily clear the session route. Resolve the active tab or an already-bound session through the native tab list. Fence late responses when the owner changes. Keep proof execution and persistence in the existing server methods, and page historical reads by cursor. Native RPC responses must contain only JSON values. Remove explicit nested `undefined` from the wire payload and exercise the actual HTTP encoder with a populated runtime record. Refresh a visible panel from project-scoped change events and coalesce bursts. For inline onboarding, use the standard MCP Apps web view and bridge.

## Verify in Native OpenCode

Record the exact Desktop and sidecar versions. Use `--plugin-dir` with the manifest folder and `--plugin-hot` when iterating. A development folder and the installed sidecar package exercise distinct loaders. Build the local Rune variant with `bun run package:release v0.3.9 /tmp/lazers-rune-package --rune`, install the archive into a disposable consumer, and register that package directory with the Desktop-owned local sidecar. The sidecar discovers package GUI exports from its home location, so place the fixture's package entry in the isolated service config. Keep the vendor's trust prompt in the test. Declare only the host capabilities used, including `server-write` for a screen that invokes mutating plugin RPCs. A `--plugin-dir` run alone cannot verify package trust or capabilities.

For live verification use a disposable Git project, the matched sidecar and a scratch app root. Launch the native window with Rune's `--inspect-socket` for tree, input and PNG evidence. Keep the check on the actual contributed screen. Compare the old and new surfaces against the same saved fixture. Inventory actions, proof diagnostics, advanced fields and revision history before moving elements. Observe loading, empty, refusals, editing and the persisted result. Use `snap` after async completion when an occluded window’s tree is still on an old frame. Save captures to the temp directory or launch working directory. For hot reload, foreground the window, type a distinctive unsaved value, change a source file, then read the editor value after the swap. An inspector that answers and a draft that survives are separate checks. Repeat the critical save on an installed archive with hot reload off. Confirm a successful profile save via both the visible revision and the server readback. For Tasks, start a disposable task in the native panel and let the mock worker reach a recorded result. Check that the visible detail updates without pressing Refresh.

## Translate an existing screen

Open both hosts with the same project, selected record, filters, inspector state and pane width before changing the layout. Capture the settled frames. Verify the row geometry and type scale in the shipped source, then use the theme tokens in the installed Rune contract. Native control defaults can change visual weight, padding and focus affordances. Check those against the reference even after the layout structure matches.

Use a generator for stable inputs the Solid surface already defines. The Tasks generator imports shared names and progress steps and extracts CSS measurements and menu order. Run `bun scripts/port-rune-task-controls.ts` to regenerate, or add `--check` to detect drift without writing. Keep callbacks, accessibility and host navigation in the native adapter. Reuse original projections and pure helpers for filtering, activity marks, and progress so a port keeps the same meaning. Verify real states and actions in both hosts. For Tasks, exercise a multi-state selection, inspect the recorded activity marks, open the same task in Trajectory and return to the inspector.
