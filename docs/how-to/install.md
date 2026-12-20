# Install or upgrade LAZERS

LAZERS 0.4.0 targets OpenCode Desktop 2.6.4. One package supplies the LAZERS service plugin and its native Rune Desktop extension.

## Check existing load paths

Use this inventory as a checklist of effective sources, not proof that no
LAZERS registration exists. For an upgrade, first quit Desktop, stop its
service, and back up LAZERS data; then inspect these paths while both are
stopped. Roots vary by platform, so resolve them for each process rather than
assuming Desktop and the service share the same environment:

- **OpenCode service:** applicable global, system, and project
  `opencode.json`/`opencode.jsonc`; resolve its config root from the
  config-only `OPENCODE_CONFIG_DIR` override or `$XDG_CONFIG_HOME/opencode`
  (default `~/.config/opencode`). Inspect both `plugin/` and `plugins/` under
  that root and the applicable system configuration root (by default,
  `/Library/Application Support/opencode` on macOS, `/etc/opencode` on Linux,
  or `C:\ProgramData\opencode` on Windows). Also inspect `.opencode/plugin/`
  and `.opencode/plugins/` at the working directory and every ancestor up to
  filesystem root, plus any enabled personal project overlay. Its separate data root is
  `$XDG_DATA_HOME/opencode` (default `~/.local/share/opencode`); do not
  substitute that for the Desktop GUI's plugin roots.
- **Desktop GUI:** inspect `plugins/` under the Desktop data root; sibling
  shared `rune-opencode/plugins/`; `plugins-override/` under the Desktop config
  root; and the Desktop process's `OPENCODE_CONFIG_DIR/plugins/`. If that
  variable is unset, also inspect literal `~/.config/opencode/plugins/`, even
  when the service uses a custom `XDG_CONFIG_HOME`. Include every
  `--plugin-dir` override.

Record each LAZERS source's scope and path, plus every registration `options`
value, especially the exact absolute `dataDirectory`. Before calling an
installation fresh, get confirmation from the owner of every applicable
managed or externally supplied OpenCode configuration. This includes macOS MDM
preferences (`/Library/Managed Preferences/<user>/ai.opencode.managed.plist`
or `/Library/Managed Preferences/ai.opencode.managed.plist`), Windows Group
Policy or Intune (`HKLM\SOFTWARE\Policies\opencode`, `Config` value), and
site/Console remote overrides (`remote_config.url` or a
`.well-known/opencode` manifest) described in the [official config
guide](https://opencode.ai/docs/config/). If an owner manages an existing
LAZERS registration, have them replace it at the same scope with its options
preserved; do not add a competing user-level registration. Coordinate changes
to system- or administrator-managed entries and folders with their owner. For
user-managed paths, remove only stale LAZERS copies or overrides (after
backing up an upgrade); keep unrelated plugins.

## Fresh install

Use this section only if the inventory and all applicable configuration owners
confirm there is no existing LAZERS entry or copy. If an owner manages one,
route its replacement through them at the same scope and with its options
preserved; do not add a competing user-level entry. If confirmation is
unavailable, do not treat the install as fresh. Otherwise, if the inventory
found a user-managed LAZERS entry or copy, use [Upgrade an existing
installation](#upgrade-an-existing-installation).

For an explicitly global installation, use the CLI:

```sh
opencode plugin add opencode-lazers@0.4.0
```

The OpenCode 2.6.4 CLI writes this entry to global config. For a project-only
installation, add the package to that project's `opencode.json` or
`opencode.jsonc` instead; do not use the CLI, which would add a global entry.
Keep unrelated plugin entries and one effective LAZERS service registration
per project; do not add a project entry when a global LAZERS registration
already serves that project.

After installation, follow the shared
[post-start verification](#verify-a-running-install).

## Upgrade an existing installation

An upgrade keeps the existing registration scope and options. Complete these
steps in order; inspect and edit files only while Desktop and its service are
stopped.

1. Quit OpenCode Desktop, then stop its service cleanly. Do not cancel native
   workers or remove their workspaces as an upgrade step.
2. Back up the existing LAZERS data using your normal stopped-service
   procedure. Do not copy only a SQLite main file while a writer may still own
   its WAL.
3. Use the [shared load-path inventory](#check-existing-load-paths). Record the
   original registration scope and options. Inspect only files and paths while
   stopped; do not invoke OpenCode CLI commands that might start the service.
4. Edit the configuration at the existing scope, preserving every intentional
   option and the exact absolute `dataDirectory`:

   - **Global installation:** replace the package value in the existing global
     entry with `opencode-lazers@0.4.0` and keep its previous `options` there.
     The CLI installer writes global config; do not run it during this offline
     upgrade.
   - **Project-only installation:** replace the package/path in that project's
     existing plugin entry in place. Do not run `opencode plugin add`, create a
     global LAZERS entry, or move project-specific options into global config.

   If the previous install was discovery-only, move its stale LAZERS copy out
   of the discovered `plugin/` or `plugins/` directory after the backup, then
   add one package registration at the same global or project scope. Never
   turn a project-only install into a global one. Keep project-specific options
   such as `dataDirectory` on that project's entry so other projects cannot
   inherit them. For example, replace only the package value in the existing
   entry:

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

5. Follow the shared [post-start verification](#verify-a-running-install);
   start Desktop and its service only once.
6. Confirm existing task history in Tasks and Trajectory, including prior
   attempts and checks. Also confirm Changes comparisons/discussions, audits,
   settings/routes and integration history. Required schema changes run
   automatically before features activate; no database reset or manual schema
   command is needed.

## Verify a running install

For either install path, start Desktop on its local service and open the
intended project. If a trust prompt appears, inspect its **Source** or path
before approving; do not require opening the inspector while the prompt blocks
it. Without a prompt, check the Desktop plugin inspector's **Path**. Do not
proceed if the GUI origin is missing or unexpected.

Then check the authenticated local service's `GET /api/plugin` response using
OpenCode 2.6.4's optional `location` query object with the intended project's
`directory`. The LAZERS entry must have `state.status: "active"` and identify
the expected package and version. Do not treat a configured entry or the CLI
plugin list as proof of activation. Open **Tasks** only after both service and
GUI origins are verified.

If startup fails, keep the database and the reported module/reason. Required
schema/data/version changes roll back together. Deploy a compatible fixed build
and retry; do not restore an old backup over live work or downgrade a database
with newer schema generations. Concurrent old/new writers are unsupported.

For later versions, follow the scope-preserving
[upgrade steps](#upgrade-an-existing-installation); `opencode plugin add` is
for fresh, explicitly global installs only. See the [official plugin
installation guide](https://opencode.ai/docs/plugins/).

## Historical v0.1.0 archive

The published v0.1.0 archive targets OpenCode Desktop 2.2.6. These instructions remain available for that release.
They apply only to v0.1.0; use the current upgrade steps above for 0.4.0.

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
