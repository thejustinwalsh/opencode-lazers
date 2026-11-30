# Dashboard shell evidence

The Chromium probe loads a one-shot `file://` fixture with OpenCode 2.4.2
(`fc31a485`) dialog slots and CSS, demo theme tokens, and the production Dashboard
registration and content. The dialog host is a stub. This checks Chromium layout
and Dashboard wiring, not regular OpenCode Desktop, native focus management or
the active GUI bundle.

`after-*.png` captures the reviewed layout. `reconstructed-before-*.png` uses
the complete Dashboard CSS from `11c3e4ed` and the previous header copy in the
same fixture, not a recording of the baseline Desktop. The 360×400 capture shows
the starting scroll position; the probe also scrolls to Tasks, reveals and
checks the inspector and its toggle, then scrolls back to Radar. Close remains
reachable. The 1280×800 probe narrows and then shortens the same open dialog.

Run the check with `bun test --timeout 120000 test/dashboard-shell`. To regenerate
captures, run `DASHBOARD_SCREENSHOTS=1 bun test/dashboard-shell/browser-probe.ts`.
Both use Chrome at its standard macOS application path. Regeneration also needs
the baseline Git object and ImageMagick to crop the narrow iframe to its exact
viewport (headless Chrome enforces a minimum top-level window width).
