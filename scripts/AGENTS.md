# Bundles and releases

- `build-server.ts: serverEntries` lists shipped workers; use `src/worker-url.ts` at runtime. Required scripts/WASM assets must survive package installation.
- Writing live `dist/` can activate the plugin. For unwatched GUI builds set `gui({ outFile })`; its Vite plugin overrides CLI `--outDir`.
- `release-package.ts` builds and smoke-installs the archive; `.github/workflows/release.yml` publishes that archive and changelog.
