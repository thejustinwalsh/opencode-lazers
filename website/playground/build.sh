#!/usr/bin/env bash
# Build in a disposable copy. Never patch an OpenCode checkout or the shipped plugin.
set -euo pipefail
site=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
curl -fsSL --retry 3 https://codeload.github.com/anomalyco/opencode/tar.gz/refs/tags/v2.6.4 |
  tar xz --strip-components 2 opencode-2.6.4/packages/desktop
cd desktop
git apply "$site/playground/opencode.patch"
bun "$site/playground/stage.ts" "$PWD/plugins/lazers"
rustup target add wasm32-unknown-unknown
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$site/node_modules/.cache/rune-target}"
export CARGO_PROFILE_RELEASE_QUICK_OPT_LEVEL=z CARGO_PROFILE_RELEASE_QUICK_LTO=thin CARGO_PROFILE_RELEASE_QUICK_STRIP=symbols
cargo build --locked --profile release-quick -p opencode-web --lib --features playground \
  --target wasm32-unknown-unknown --message-format=json-render-diagnostics > "$work/build.jsonl"
pack=$(bun -e 'for(const row of (await Bun.stdin.text()).trim().split("\n").map(JSON.parse))
  if(row.reason==="build-script-executed" && row.package_id.includes("apps/desktop#")) console.log(row.out_dir)' < "$work/build.jsonl")
test -s "$pack/web-plugins/lazers.psbcpack"
out="$work/rune"
mkdir -p "$out/plugins"
wasm-bindgen --target web --out-name app --out-dir "$out" \
  "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release-quick/opencode_web.wasm"
# Pages does not guarantee compression of large WASM. Stream the archive in the iframe.
gzip -9n < "$out/app_bg.wasm" > "$out/runtime.bin"
rm "$out/app_bg.wasm"
cp "$pack/web-plugins/lazers.psbcpack" "$out/plugins/"
cp -R apps/web/fonts LICENSE THIRD_PARTY_NOTICES.md "$out/"
cargo metadata --locked --format-version 1 --filter-platform wasm32-unknown-unknown > "$work/metadata.json"
crate_dir() {
  bun -e 'console.log(require("node:path").dirname((await Bun.stdin.json()).packages.find(p=>p.name===process.argv[1]).manifest_path))' "$1" < "$work/metadata.json"
}
cp "$(crate_dir rune-highlights)/vendor/highlights.wasm" "$out/"
node scripts/web-icons.mjs "$(crate_dir rune-theme-opencode)" "$out/icons"
rm -rf "$site/public/rune"
mv "$out" "$site/public/rune"
