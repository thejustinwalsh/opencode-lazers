# Install or upgrade LAZERS

LAZERS 0.4.0 targets OpenCode Desktop 2.6.4. One package supplies the LAZERS service plugin and its native Rune Desktop extension.

## Fresh install

Use this section only when LAZERS is not already installed. If an older LAZERS
entry or copy exists, use [Upgrade an existing installation](#upgrade-an-existing-installation)
so the old service is stopped and its data is backed up before config changes.

Before installing, check global and project `opencode.json`/`opencode.jsonc`
plugin entries, the global OpenCode `plugins/` directory (usually
`~/.config/opencode/plugins/`), and the project's `.opencode/plugins/`
directory. Remove any stale LAZERS copy so the native package has one load
path; keep unrelated plugins.

Install the package with OpenCode's plugin installer:

```sh
opencode plugin add opencode-lazers@0.4.0
```

OpenCode loads the server plugin and native Rune extension from this same
package. Restart Desktop and its service, then select **Architect** and open
**Tasks**.

## Upgrade an existing installation

Complete these steps in order. Do not change plugin configuration while the
prior service is running.

1. Stop the prior OpenCode/LAZERS service cleanly. Do not cancel native workers
   or remove their workspaces as an upgrade step.
2. Back up the existing LAZERS data using your normal stopped-service
   procedure. Do not copy only a SQLite main file while a writer may still own
   its WAL.
3. Before editing config, record the existing LAZERS registration and every
   option on it. Check all applicable global, system, and project
   `opencode.json`/`opencode.jsonc` files, plus auto-discovered copies in the
   OpenCode config `plugins/` directory and project `.opencode/plugins/`
   directories. Remove stale LAZERS registrations or copies only after the
   backup; keep all unrelated plugins.
4. Install or update the package:

   ```sh
   opencode plugin add opencode-lazers@0.4.0
   ```

   Consolidate to one LAZERS registration; do not leave an old path beside
   the new package entry. Reapply every option from the old entry to that one
   entry. In particular, preserve the exact absolute `dataDirectory` so the
   service opens the existing task database and sidecar data rather than an
   empty default directory. If OpenCode added a string entry, make that
   surviving entry an object and restore the old options:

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

   Keep any other previous option keys in the same `options` object. If the
   old entry had no options, a string package entry is sufficient.

5. Restart the regular service and Desktop. Required schema changes run
   automatically before features activate; no database reset or manual schema
   command is needed.
6. Confirm existing task history in Tasks and Trajectory, including prior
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

## Test unmerged native changes

The native Rune extension uses manifest contract 1.22 and is built for the
official OpenCode Desktop 2.6.4 host and its matching sidecar. Do not use an
older Desktop or a live user profile for this check. Keep the test project,
service config, app root and install disposable; never copy files into a live
package or register this checkout in the regular service.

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
receipt does not establish behavior in Desktop.

The packer writes generated `dist/` files in this checkout. Run it only when
the regular service is not loading this checkout. It does not change an
installed package.

### Install and test in a disposable Desktop profile

Install the qualified archive into a disposable consumer, not with
`opencode plugin add` and not into the normal OpenCode package cache:

```sh
archive="$PWD/.cache/rune-test-unique-run-id/opencode-lazers-0.4.0.tgz"
consumer="$(mktemp -d "${TMPDIR:-/tmp}/lazers-rune-consumer.XXXXXX")"
printf '{"name":"lazers-rune-consumer","private":true}\n' > "$consumer/package.json"
(cd "$consumer" && bun add --ignore-scripts "$archive")
```

Configure the matching Desktop-owned 2.6.4 sidecar to load the absolute
`$consumer/node_modules/opencode-lazers` path from an isolated service config.
Use a disposable `dataDirectory` and project; do not edit the regular global or
project config. An isolated config entry has this shape:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/lazers-rune-consumer/node_modules/opencode-lazers",
      "options": {
        "dataDirectory": "/absolute/path/to/lazers-rune-consumer/data",
      },
    },
  ],
}
```

Keep the vendor trust prompt in the check. Inspect the native panel and
exercise its real actions against the disposable project. The final
installed-archive check must run with hot reload off.

The 2.6.4 host also supports `--plugin-dir` with the manifest directory and
`--plugin-hot` for source iteration. That development-folder loader is not the
installed-package loader and does not verify package trust or capabilities;
use the disposable archive install above for that evidence. Do not sync the
legacy `dist/gui-experimental.cjs` bundle or install an unmerged Git reference
for the native Rune check, and do not pass `--plugin-dir` during the final
installed-archive check.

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
