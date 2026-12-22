# LAZERS panels in the browser

From `website`, run `bun run playground` before `bun run build`. Use the repository Bun version, Node, rustup and wasm-bindgen-cli 0.2.129. The playground build downloads OpenCode 2.6.4 into a temporary directory, applies the web-only patch and builds its offline host. Cargo uses `website/node_modules/.cache/rune-target` unless CARGO_TARGET_DIR is set. Pages runs both builds. Local builds without the generated runtime use the Solid stories.

One iframe, WebGPU device and plugin VM serve Tasks, Radar, Trajectory, Agents and Semantics. The most visible panel plays. The current panel keeps a lead within ten percentage points, and a gesture takes control until 90 seconds of inactivity or chapter selection. Inactive plates show the captured panels in `public/panels`. The player switches to Solid on boot failure. The opaque runtime.bin suffix keeps static hosts from decoding gzip before the streaming loader.

The staging scripts copy the shipped Rune components into a disposable plugin and bind offline story data to the host reads. The patch enables element shaders in the pinned playground and includes Radar's WGSL. No project, server, provider credentials or live GitHub writes are involved. The walkthroughs cover the recorded data only. Cross-panel navigation, live benchmarks, and persistent settings changes are outside this playground.

## Refresh the demo previews

After changing a panel or story, build the Rune playground and website. From `website`, capture the opening frame from each built story in headless Chrome, then rebuild to include the new images.

```sh
PLAYWRIGHT_CORE=/absolute/path/to/playwright-core/index.mjs node test/e2e/first-frame.mjs public/panels
bun run build
```

The capture uses the shared WASM player and checks the active chapter. The website requests Rune’s dark theme on every system. Capture runs with a light browser preference at 1× and 2×. Reduced motion opens on the final chapter, so those previews have a `-final` suffix.

## Compare with Desktop

Check that one runtime.bin and one lazers.psbcpack serve all five stories. Check the panel-data-ready marks, actual visible rows and chart content. On WebGPU, verify Radar's pulse shader compiles and draws during inspect and stops when the panel is parked.

| Browser fragment after /demo/index.html       | Native sample      | Desktop size |
| --------------------------------------------- | ------------------ | ------------ |
| #panel=tasks&story=hero&at=inspect            | sample file below  | 894x701      |
| #panel=radar&story=radar&at=inspect           | radar:inspect      | 894x681      |
| #panel=trajectory&story=trajectory&at=inspect | trajectory:inspect | 914x801      |
| #panel=models&story=models&at=compare         | models:compare     | 914x841      |

After building the stories, run from `website` with the 2.6.4 executable. For Tasks use the path to sample.json as the last argument of stage.ts. Use a fresh temporary directory per sample.

```sh
work=$(mktemp -d)
bun playground/native.ts > "$work/sample.json"
bun playground/stage.ts "$work/plugins/lazers" radar:inspect
RUNE_DIRS_ROOT="$work/root" OPENCODE_CONFIG_DIR="$work/config" "$OPENCODE_DESKTOP" --plugin-dir "$work/plugins" --snap "$work/native.png" --tree "$work/tree.json" --at 3 --size 894x681 --theme dark --scale 1 --settle
```

Compare the plugin-lazers panel rectangle in the native tree with the browser at the same dimensions. The native session identifier can wrap onto a second line.
