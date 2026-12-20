# Install or upgrade LAZERS

LAZERS 0.4.0 targets OpenCode Desktop 2.6.4. One package supplies the LAZERS service plugin and its native Rune Desktop extension.

## Fresh install

Use this section only when LAZERS is not already installed. If an older LAZERS
entry or copy exists, use [Upgrade an existing installation](#upgrade-an-existing-installation)
so the old service is stopped and its data is backed up before config changes.

For a global installation, use the CLI:

```sh
opencode plugin add opencode-lazers@0.4.0
```

The OpenCode 2.6.4 CLI writes this entry to global config. For a project-only
installation, add the package to that project's `opencode.json` or
`opencode.jsonc` instead; do not use the CLI, which would add a global entry.
Keep unrelated plugin entries and one effective LAZERS service registration
per project; do not add a project entry when a global LAZERS registration
already serves that project.

OpenCode loads the server plugin and native Rune extension from this same
package. Restart Desktop and its service, then select **Architect** and open
**Tasks**.

## Upgrade an existing installation

An upgrade keeps the existing registration scope and options. Complete these
steps in order; do not change configuration while the prior service is running.

1. Stop the prior OpenCode/LAZERS service cleanly. Do not cancel native workers
   or remove their workspaces as an upgrade step.
2. Back up the existing LAZERS data using your normal stopped-service
   procedure. Do not copy only a SQLite main file while a writer may still own
   its WAL.
3. Before editing config, record each existing LAZERS service registration:
   its scope, package/path and all `options` values, especially the exact
   absolute `dataDirectory`. Inspect applicable global, system and project
   `opencode.json`/`opencode.jsonc` files. Also inspect OpenCode's global
   `plugins/` directory (usually `~/.config/opencode/plugins/`) and project
   `.opencode/plugins/` directories for auto-discovered service or Desktop
   copies. Keep unrelated entries and plugin directories.
4. Inspect Desktop's native plugin sources separately from the service
   registration. Folder and development/override sources can select a GUI
   independently; inspect the Desktop's loaded source/origin, native plugin
   folders, and any `--plugin-dir` development override (including
   `--plugin-hot` when enabled). Remove only stale LAZERS native copies or
   overrides. Confirm the loaded GUI origin is the intended 0.4.0 package's
   `./gui-experimental` export, whose Rune manifest is
   `desktop/rune/plugin.toml`, and confirm the service package registration
   separately. A correct service entry does not rule out a shadowing Desktop
   source.
5. Replace the registration in its existing scope:

   - **Global installation:** `opencode plugin add` writes global config.
     Update the one global LAZERS entry to `opencode-lazers@0.4.0` and reapply
     all its previous `options` on that entry.
   - **Project-only installation:** replace the package/path in that project's
     existing plugin entry in place. Do not run `opencode plugin add`, create a
     global LAZERS entry, or move project-specific options into global config.

   Preserve intentional options at their original scope. In particular, keep
   a project-specific `dataDirectory` on that project's entry so another
   project cannot inherit it. For example, replace only the package value in
   the existing global or project entry:

   ```jsonc
   {
     "plugins": [
       {
         "package": "opencode-lazers@0.4.0",
         "options": {
           "dataDirectory": "/absolute/path/from/the/previous/entry",
         },
       },
     ],
   }
   ```

   Keep any other previous option keys in that same entry. Remove only stale
   duplicate LAZERS entries for the effective location; do not add a second
   registration alongside an intentional one.

6. Before restart, verify the service registration at its original scope. For
   global installs, `opencode plugin list` checks the global package entry;
   for project-only installs, inspect the project's effective config. Verify
   the Desktop GUI source/origin separately so a folder or override does not
   shadow the native package.
7. Restart the regular service and Desktop. Required schema changes run
   automatically before features activate; no database reset or manual schema
   command is needed.
8. Confirm existing task history in Tasks and Trajectory, including prior
   attempts and checks. Also confirm Changes comparisons/discussions, audits,
   settings/routes and integration history.

If startup fails, keep the database and the reported module/reason. Required
schema/data/version changes roll back together. Deploy a compatible fixed build
and retry; do not restore an old backup over live work or downgrade a database
with newer schema generations. Concurrent old/new writers are unsupported.

To update later, use `opencode plugin add opencode-lazers@X.Y.Z` with the
published version. See the [official plugin installation
guide](https://opencode.ai/docs/plugins/).

## Historical v0.1.0 archive

The published v0.1.0 archive targets OpenCode Desktop 2.2.6. These instructions remain available for that release.

### Install v0.1.0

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

## Qualify an unmerged native archive

The native Rune extension uses manifest contract 1.22 and is built for the
official OpenCode Desktop 2.6.4 host. The procedure below qualifies the archive
and its installed package contract; it does not test a live Desktop window.
Do not register this checkout in the regular service or use a live user
profile.

### Build and qualify the local archive

From this checkout, with the pinned Bun and dependencies installed, choose a
fresh output directory and run the Rune release packer described in
[release preparation](release.md):

```sh
bun run package:release v0.4.0 .cache/rune-test-unique-run-id --rune
```

Use a new directory for every run. The output includes
`.cache/rune-test-unique-run-id/opencode-lazers-0.4.0.tgz` and a
`qualification.json` receipt. The packer builds the server, stages the native
`desktop/rune` manifest and entry, installs the archive into a temporary
consumer, and checks package inventory and upgrade contracts. A passing
receipt verifies archive/package qualification, not native rendering, trust
prompts, or live actions in Desktop.

The packer writes generated `dist/` files in this checkout. Run it only when
the regular service is not loading this checkout. It does not change an
installed package.

A separate native live smoke test is appropriate only when an independently
configured OpenCode Desktop 2.6.4 and its matching sidecar are already
confirmed isolated from the regular installation. Confirm that the sidecar's
inherited service state, effective service config, and `dataDirectory` are
separate; use a disposable project; and verify that the loaded GUI origin is
the intended qualified archive's package, with no stale folder or development
override shadowing it. A scratch Desktop app root alone does not isolate the
sidecar or service. If those conditions are not already met, stop after
archive/package qualification; do not launch another Desktop instance or
change the regular service to create an isolation setup.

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
