# Install or upgrade LAZERS

LAZERS 0.4.0 targets OpenCode Desktop 2.6.4. One package supplies the LAZERS service plugin and its native Rune Desktop extension.

When replacing an older package, checkout, or archive, remove its old LAZERS path from global and project plugin configuration and remove any project copy under `.opencode/plugins/lazers`. OpenCode combines plugin entries from applicable configs, so check each one. Keep exactly one LAZERS path and preserve all unrelated plugin entries.

Install or upgrade with OpenCode's plugin installer:

```sh
opencode plugin add opencode-lazers@0.4.0
```

The package includes the server and the native Desktop manifest and entry. OpenCode loads the native extension from that same package; do not install or configure a separate GUI copy. Restart Desktop and its service, then select **Architect** and open **Tasks**.

To test unmerged changes from a local build, see [Testing unmerged changes](#testing-unmerged-changes).

To update later, run `opencode plugin add opencode-lazers@X.Y.Z` with the published version. See the [official plugin installation guide](https://opencode.ai/docs/plugins/).

## Preserve data during an upgrade

1. Stop the prior OpenCode/LAZERS service cleanly before upgrading. Do not cancel
   native workers or remove their workspaces as an upgrade step.
2. Keep a consistent backup using your normal stopped-service backup procedure.
   Do not copy only a SQLite main file while a writer may still own its WAL.
3. Install the new version with `opencode plugin add opencode-lazers@X.Y.Z`,
   keeping the existing plugin data and the single LAZERS configuration path.
   Restart the regular service. Required schema changes run automatically
   before features activate; no database reset or manual schema command is
   needed.
4. Confirm tasks, attempts/trajectory, Changes comparisons/discussions, audits,
   settings/routes and integration history. Repeat startup and confirm those reads.

If startup fails, keep the database and the reported module/reason. Required
schema/data/version changes roll back together. Deploy a compatible fixed build
and retry; do not restore an old backup over live work or downgrade a database
with newer schema generations. Concurrent old/new writers are unsupported.

## Previous archive release

The published v0.1.0 archive targets OpenCode Desktop 2.2.6. These instructions remain available for that release.

## Install v0.1.0

Run these commands in a terminal with Bun installed:

```sh
(
  set -e
  install_dir="$HOME/.local/share/opencode/lazers-plugin"
  mkdir -p "$install_dir"
  cd "$install_dir"
  curl --fail --location \
    --output opencode-lazers-0.1.0.tgz \
    "https://github.com/thejustinwalsh/opencode-lazers/releases/download/v0.1.0/opencode-lazers-0.1.0.tgz"
  bun add --ignore-scripts ./opencode-lazers-0.1.0.tgz
  printf '%s/node_modules/opencode-lazers\n' "$PWD"
)
```

Copy the absolute path from the last command. Add that path to OpenCode's `plugins` list, usually in `~/.config/opencode/opencode.json` or `~/.config/opencode/opencode.jsonc`:

```json
{
  "plugins": ["/absolute/path/from-the-last-command/node_modules/opencode-lazers"]
}
```

Merge the LAZERS path into the existing global `plugins` list. Remove any older LAZERS path, including a development checkout. Keep every other plugin entry.

See the [OpenCode plugin configuration guide](https://opencode.ai/docs/plugins/) for config locations and plugin loading rules.

Check the project before you add the global entry. OpenCode can also auto-discover a project plugin under `.opencode/plugins/`. Move any legacy `.opencode/plugins/lazers` copy out of that folder. Remove any project-level `plugins` entry for LAZERS. Keep one LAZERS load path total.

Restart OpenCode Desktop and its background service. Select **Architect** from the agent list. Open **Tasks** or run `/lz-tasks` to check that the panel loads.

The archive includes the plugin source and built Desktop bundle. The install command skips lifecycle scripts. You do not need to build the plugin.

## Upgrade from a release archive

Keep the same install directory and plugin path. Find the new version and archive name on the [GitHub releases page](https://github.com/thejustinwalsh/opencode-lazers/releases).

Replace `X.Y.Z` in these commands with the published version:

```sh
(
  set -e
  cd "$HOME/.local/share/opencode/lazers-plugin"
  version="X.Y.Z"
  curl --fail --location \
    --output "opencode-lazers-${version}.tgz" \
    "https://github.com/thejustinwalsh/opencode-lazers/releases/download/v${version}/opencode-lazers-${version}.tgz"
  bun add --ignore-scripts "./opencode-lazers-${version}.tgz"
)
```

Keep one LAZERS path in the global `plugins` list. Restart OpenCode Desktop and its background service after the install.

## Testing unmerged changes

The running Desktop loads the package registered in the global `plugins` list, not the development checkout. `opencode plugin list` prints the registered path; local installs are snapshots under `~/.local/share/opencode-lazers/installs/`, keyed by their source commit and recorded in a `source-commit` file. The checkout's `.opencode/plugins/lazers` path is denied by plugin policy, so building inside the checkout updates files Desktop never loads. Keep one LAZERS load path: never register a checkout alongside an install.

Run `bun run verify` before syncing a build and verify the changed flow in the running product afterwards. A synced install is a disposable testing artifact: it diverges from its `source-commit`, so the released package stays the source of truth and testing ends with a restore.

### GUI-only changes

The GUI bundle `dist/gui-experimental.cjs` is evaluated when Desktop loads the plugin; replacing the file on disk does not re-evaluate it.

1. Build and verify the bundle: `bun run build:gui`.
2. Find the registered package root with `opencode plugin list`.
3. Back up the installed bundle, then sync the built one:

   ```sh
   install=<package root from plugin list>
   cp "$install/dist/gui-experimental.cjs" \
     "$install/dist/gui-experimental.cjs.bak-$(date +%Y%m%d%H%M%S)"
   cp dist/gui-experimental.cjs "$install/dist/gui-experimental.cjs"
   ```

4. Reload the OpenCode Desktop window, or restart the app. No service restart is needed: the server bundle is unchanged.

### Changes that touch the server

The server bundle — `dist/server.js`, the worker scripts and the WASM assets listed by `serverEntries` and `serverAssets` in `scripts/build-server.ts` — runs inside the background service.

1. Build everything: `bun run build`.
2. Back up the install's `dist/`, then sync the built `dist/` into the registered package the same way as above.
3. Restart the background service with `opencode service restart`, then restart Desktop. Stop the prior service cleanly and do not cancel native workers or remove their workspaces as a restart step; old and new writers must not run concurrently.

### Committed branches

`opencode plugin add` accepts npm registry or Git package specifiers; see `opencode plugin add --help`. For a change worth testing as committed state, commit it to a branch and install from the Git reference. The installer owns the configuration entry, and there is no snapshot surgery to undo.

### Rolling back

Restore the `.bak-*` backup over the synced file, then reload Desktop or restart the service. To return to the released package, install it with `opencode plugin add opencode-lazers@X.Y.Z`.

## Local inference in earlier installs

The native 0.4.0 Desktop extension does not include the local-model dictation
and Read Aloud features from earlier Solid-based installs. Earlier Solid-based
installs retain those controls; the native Settings page does not manage their
downloaded models. The task workflow continues to use your selected OpenCode
model; local inference is not required.

## Optional copy-on-write worktrees

Enable **Share tracked files in worktrees** in **Settings → LAZERS → Projects** for the project. It is off by default. LAZERS then selects its Git-compatible strategy for new Desktop and task worktrees, replacing other registered strategies while enabled, and clones eligible, byte-identical tracked files before OpenCode runs the project's start command. OpenCode still runs that command once with its usual arguments and environment. Checkout and source remain independently writable.

The equivalent plugin option remains available for project configuration. Its legacy object form is still accepted:

```json
{
  "worktreeCopyOnWrite": { "caches": ["node_modules", "packages/web/node_modules"] }
}
```

After a successful native task-worktree create, LAZERS may seed configured ignored caches only when native project observations show no start command and an unchanged project record/update stamp before and after creation. The legacy `true` option defaults to `node_modules`; the object form selects project-relative cache paths. Because OpenCode exposes a millisecond update stamp rather than a revision counter, LAZERS first waits past the sampled stamp and skips seeding on uncertain or changed metadata. It uses Darwin's `renamex_np(RENAME_EXCL)` or Linux's `renameat2(RENAME_NOREPLACE)` and fails closed if the mounted filesystem does not support atomic no-replace publication. Desktop worktrees are never seeded. If a start command is configured or its captured-command race is observed, LAZERS leaves cache directories to OpenCode and the project.

Atomic publication does not make the source cache a snapshot. Choose relocatable caches and keep them quiescent during creation. If other processes may modify a cache, omit that path, or set `"caches": []` to disable seeding without turning off tracked-file sharing.

A filesystem without clone support uses an ordinary Git checkout. Repositories with post-checkout, post-index-change, or reference-transaction hooks, external checkout filters, filesystem monitoring, sparse checkout, or submodules also keep their ordinary checkout; Git still runs those hooks normally, including reference-transaction hooks in the source and linked checkout. If conditional includes or worktree-specific Git settings make it unclear which configuration the linked checkout will use, LAZERS skips both tracked-file sharing and optional cache seeding. LAZERS never rewrites tracked files after native start; command edits, created files, failures, cache changes, and any command descendants that remain active are left to OpenCode and the project. Initial creation still needs space for one ordinary checkout. OpenCode records the returned directory in its native inventory; the same Git worktree strategy ID keeps existing worktrees listable and removable after disabling or restarting. Turning sharing off affects new worktrees only.

LAZERS retires finished audit and verification checkouts while the task continues through delivery. A dirty checkout or active shell stays available. Open the task's history for the cleanup reason. If the OpenCode service cannot report detached shells, LAZERS preserves the checkout and retries. This maintenance runs independently of dispatch.
