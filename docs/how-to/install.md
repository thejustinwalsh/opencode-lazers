# Install or upgrade LAZERS

LAZERS 0.3.2 targets OpenCode Desktop 2.4.3. Install the npm package with OpenCode's plugin installer:

```sh
opencode plugin add opencode-lazers@0.3.2
```

Restart Desktop and its service, then select **Architect** and open **Tasks**.
The package includes the server, Desktop bundle, worker scripts, and Fallow WebAssembly modules. No plugin build is needed.

When upgrading from a local checkout or archive, remove its LAZERS entry from the existing global `plugins` list so only the npm installation remains. Keep every other plugin entry. Also remove any legacy project copy under `.opencode/plugins/lazers`.

To update later, use `opencode plugin add opencode-lazers@X.Y.Z` with the published version. See the [official plugin installation guide](https://opencode.ai/docs/plugins/).

## Preserve data during an upgrade

1. Stop the prior OpenCode/LAZERS service cleanly before upgrading. Do not cancel
   native workers or remove their workspaces as an upgrade step.
2. Keep a consistent backup using your normal stopped-service backup procedure.
   Do not copy only a SQLite main file while a writer may still own its WAL.
3. Install the new plugin and restart the regular service. Required schema
   changes run automatically before features activate; no database reset or
   manual schema command is needed.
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

## Optional local inference

The task workflow uses your selected OpenCode model. Local inference does not need to be on.

Local dictation and Read Aloud live in **Settings → LAZERS**. They share the ruNNtime Omni model, which downloads about 1.6 GB on first use. Choose the model for System One decisions under **Projects → Decision model**.

See [user controls](../reference/user-controls.md#local-inference) for feature switches and cache controls.

## Optional copy-on-write worktrees

Set `worktreeCopyOnWrite` in the LAZERS plugin options in the project's OpenCode configuration. The default is off. With `true`, LAZERS shares matching tracked files and seeds an ignored root `node_modules` when the primary checkout is clean and matches the requested commit. To choose different dependency or build directories, provide project-relative paths:

```json
{
  "worktreeCopyOnWrite": { "caches": ["node_modules", "packages/web/node_modules"] }
}
```

Choose caches that the project's tools can relocate. Cache seeding is not an atomic snapshot, and LAZERS does not validate the bytes of ignored caches against the requested commit. Keep the source cache directories quiescent while the worktree is created. If other processes may write to a cache during creation, omit that directory or set `"caches": []` to disable all cache seeding and keep sharing tracked files. External links and partially copied caches are skipped.

A filesystem without clone support uses a normal Git checkout. Repositories with a post-checkout hook, a worktree start command, sparse checkout, submodules, or a custom worktree strategy keep their native checkout. Sharing runs after Git creates the checkout, so initial creation still needs space for one ordinary checkout. OpenCode records the returned directory in its native inventory. Worker sessions and non-forced cleanup use the same project worktree location with either setting. Turning sharing off keeps existing worktrees usable.

LAZERS retires finished audit and verification checkouts while the task continues through delivery. A dirty checkout or active shell stays available. Open the task's history for the cleanup reason. If the OpenCode service cannot report detached shells, LAZERS preserves the checkout and retries. This maintenance runs independently of dispatch.
