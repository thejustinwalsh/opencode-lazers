# Tasks in the browser

Run `bun run playground` from `website` before `bun run build`. Use the repository Bun version, Node, rustup and wasm-bindgen-cli 0.2.129. The playground script downloads OpenCode 2.6.4 into a temporary directory, installs its wasm32 target, and builds the upstream offline playground. It keeps Cargo artifacts in `website/node_modules/.cache/rune-target` unless CARGO_TARGET_DIR is set. Pages runs both builds. Without generated assets, local site builds retain the Solid demo.

The patch selects the Tasks panel as the viewport, loads only the LAZERS plugin and redirects Tasks RPCs to the local story. The staging script copies the production Rune components, substitutes the fixture session and exposes chapter selections to the panel. It fails when an injection point changes. No project or live server is required. Only list and detail reads are implemented. Navigation to other panels and writes are outside this demo.

Use `/demo/index.html#panel=tasks&story=hero&at=inspect` and `/demo/index.html#panel=tasks&story=qa-tasks` on the website. Check for the performance mark `tasks-data-ready` and a successful lazers.psbcpack request. A failed boot returns to Solid with `solid=1` in the hash. The opaque tasks.bin suffix keeps static hosts from decoding the gzip stream before the loader.

For native comparison, from the website directory, with a temporary output directory and the 2.6.4 desktop executable:

```sh
work=$(mktemp -d)
bun playground/native.ts > "$work/sample.json"
bun playground/stage.ts "$work/plugins/lazers" "$work/sample.json"
"$OPENCODE_DESKTOP" --plugin-dir "$work/plugins" --snap "$work/native.png" --tree "$work/tree.json" --at 3 --size 894x701 --theme dark --scale 1 --settle
```

Compare the plugin-lazers-tasks rectangle from the native tree against the 420 × 600 inspector chapter. Test selection, search, chapter seeking and touch takeover in the embedded page. A user gesture pauses the clock until a chapter is chosen or 90 seconds pass without input. With reduced motion the idle view stays still.
