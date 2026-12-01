# Dashboard shell evidence

The Chromium probe loads a one-shot `file://` fixture with OpenCode 2.4.2
(`fc31a485`) dialog slots and CSS, demo theme tokens, and the production Dashboard
registration and content. The dialog host is a stub. This checks Chromium layout
and Dashboard wiring, not regular OpenCode Desktop, native focus management or
the active GUI bundle.

`after-*.png` captures the earlier asymmetric layout. `reconstructed-before-*.png` uses
the complete Dashboard CSS from `11c3e4ed` and the previous header copy in the
same fixture, not a recording of the baseline Desktop. The 360×400 capture shows
the starting scroll position; the probe also scrolls to Tasks, reveals and
checks the inspector and its toggle, then scrolls back to Radar. Close remains
reachable. The 1280×800 probe narrows and then shortens the same open dialog.
The fixture includes a visible 64px header-shaped reservation, not the actual
Desktop chrome. Dashboard overlays it with equal 16px margins; the probe checks
the four insets and fill at each viewport and during resize.
The 800×400 probe checks mirrored pane placement and arrow keys in RTL, then
shortens the wide dialog to 240px to check that the inspector remains reachable
through user-scrollable regions.

Run the check with `bun test --timeout 120000 test/dashboard-shell`. To regenerate
captures, run `DASHBOARD_SCREENSHOTS=1 bun test/dashboard-shell/browser-probe.ts`.
Set `DASHBOARD_BEFORE_SCREENSHOTS=1` as well to regenerate reconstructed-before
captures, which requires the baseline Git object. Both use Chrome at its standard
macOS application path. Regeneration needs ImageMagick to crop the narrow iframe
to its exact viewport (headless Chrome enforces a minimum top-level window width).
