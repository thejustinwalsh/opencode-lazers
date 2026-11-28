# Changes reading pass: candidate evidence

## Candidate under review

This is evidence for the LZ-297 task worktree, not an integrated Desktop build.
No integrated commit or regular Desktop observation is claimed here. Architect
should record the integrated commit and append actual host observations after
reload; unobserved cases below remain open probes, not implied passes.

## Executed candidate probes

Commands run in the task worktree:

```sh
bun test --timeout 120000 src/code-review/ui/ test/code-review/reading-experience/ src/tasks/links.test.ts
bun run build:gui
bun run build:server
bun run verify && git diff --check
```

Observed results:

- Reading/UI/link regressions: **139 pass, 0 fail**, 386 assertions across 32 files.
- GUI build: Vite transformed 1,203 modules; `dist/gui-experimental.cjs` built and the
  renderer-global smoke check passed.
- Server build: `bun scripts/build-server.ts` exited successfully.
- Quality: formatter, lint autofix, bounded-read checks, RPC-read checks, and TypeScript
  checking passed. Lint printed existing warnings outside the changed UI paths.
- Fallow task audit: pass, zero introduced/worsened findings; 11 inherited context findings.
- `git diff --check` passed.

The registered structural probe uses `registerCodeReview`, its real fixture store,
pinned base/head source identities, `structuralAnalysisSource`, `ReviewSession`, and the
retained Pierre item path. `src/z-feature.ts` changes `value.trim()` to
`value.trim().toLowerCase()` while keeping `stable` unchanged. The rendered shadow-root
probe sees diff token spans and context rows; created/deleted files have no fabricated
intraline token marks. Mismatched comparison/source identity, side, revision/object, and
diff path are rejected and rendered as an honest line fallback.

The registered inventory probe confirms the following actual sequence for its mixed
fixture, including conflict, source, added/deleted, rename endpoints, config, tests,
documentation, generated output, lockfile, and binary:

```text
src/conflict.ts
src/created.ts
src/deleted.ts
src/new-name.ts
src/old-name.ts
src/z-feature.ts
a/package.json
tests/reader.test.ts
docs/readme.md
generated/api.generated.ts
pnpm-lock.yaml
assets/image.png
```

The test asserts this is the session/Pierre item order, checks next and previous change
navigation against it, and verifies that initial near-loading reads only the first
ranked neighborhood. A live inventory with a missing pinned base keeps the file visibly
unavailable and issues neither a source read nor structural-analysis read for that path.
Separate tests cover stable file/side/range anchors across reordered item sequences,
inventory arrival before prefetch, and bounded traversal.

Rendered shadow-root tests switch between two same-mode host token sets after render,
assert the bridge and syntax styles still reference the changing host variables, and
check the light/dark contrast rules and selection token wiring. This exercises Pierre
in Happy DOM; it verifies live CSS-variable wiring, not browser-computed color values or
actual OpenCode Desktop theme behavior.

## Reproducible renderer harness probes

The harness uses real commit-range source text and the bundled Difftastic WASM output.
From the repository root, prepare its generated input with:

```sh
bun test/code-review/review-ui/generate.ts
```

Start it only through Portless, following `$portless-dev-servers`:

```sh
bunx portless@latest run --name lazers-review-harness bunx vite --config test/code-review/review-ui/vite.config.ts
```

Use `https://lazers-review-harness.localhost:1355/#w=420&mode=dark` for a narrow dark
view and `#w=960&mode=dark` for a wide view. In the page console:

1. Compare changed token spans with unchanged context, then call
   `__review.expand(filePath, 8)` to expose a larger context window.
2. Call `__review.setPalette("midnight")` without changing mode; confirm the rendered
   shadow styles still reference host variables. Call `__review.setMode("light")` and
   back to `"dark"`; inspect syntax, selection and contrast.
3. Call `__review.setSplit(true)` and `__review.setWrap(true)`, create a line selection,
   and inspect `__review.state.selection` and `__review.textSelection()`.
4. Add `fallback=<path>` to the hash for a line-rendered file and verify it remains
   readable without structural context dimming.

The harness host-token stylesheet supplies default light/dark values and a deliberately
different `palette=midnight`; these are harness inputs, not observations of the
person's installed OpenCode theme.

## Regular Desktop probes for the integrated candidate

After Architect integrates and reloads the regular OpenCode Desktop plugin, record the
integrated commit and the actual OpenCode version/theme names. Do not use a separate
verification profile. With one Changes comparison containing the listed file kinds:

1. At a narrow window width, select a source line and record its path, side, and range.
   Resize wide, page in more inventory, and allow structural facts to arrive. Confirm
   the same path/range remains selected and the visible source anchor does not jump.
2. Verify the file list, visible Pierre order, nearby loading, and next/previous changes
   agree. Record the displayed rationale for conflict/source/config/generated/lock and
   binary cases; do not infer semantic or risk facts from labels.
3. In the host, change between two dark themes without changing mode, then switch
   dark→light→dark. Confirm backgrounds, syntax, selection, and text contrast update
   without reopening Changes or losing selection.
4. Inspect a real structural change with unchanged context, a created/deleted file,
   and any degraded/unavailable/binary fallback present. Confirm only genuine structural
   context is dimmed and fallbacks remain readable and unlabelled as structural.
5. Follow an in-panel review link, navigate away and back, and confirm pinned source
   identities and loaded state remain intact.

**Not exercised in this candidate:** the regular Desktop plugin reload, actual host
theme switches, actual narrow/wide Desktop layout, live link navigation, and integrated
commit composition. Record each result only after observing it; retain this list as
unverified if the probe is not run.
