# Working on LAZERS

Read [README.md](README.md) for the product overview. Read [the contributor contracts](docs/reference/contributor-contracts.md) for product contracts and task acceptance boundaries. For OpenCode integration, find the relevant entry in [.agents/docs/opencode-api.md](.agents/docs/opencode-api.md) and read its linked pinned V2 definitions. Keep host adapters small.

Use strict TypeScript and Bun's native formatter, linter, and typechecker. Keep their command names unshadowed by package scripts. Run tests with `bun test --timeout 120000 <files>` or `bun run test <files>`, never bare `bun test`: Bun's 5 s per-test default fails correct work on a loaded machine, and on this Bun only the command-line flag applies to every test file (preloads, `bunfig.toml` and environment variables do not). The runtime adds the flag to `bun test` checks that lack one (`src/runner/test-hang-guard.ts`). LAZERS is one reusable plugin package.

Define workflow states and transitions in XState. Reuse `lifecycleMachines` for
runner lifecycles; do not introduce SQL-only transitions or implicit workflow
states. See [runtime state machines](design/runtime-state-machines.md).

Treat the database as the working set: query and page instead of loading history,
store derived views and update them incrementally, read the host by cursor, and own
per-project resources on the project core. See [data handling](design/data-handling.md).

Keep host churn out of the network: key GUI polling leases by semantic state, make
effect re-runs idempotent, and coalesce event bursts instead of restarting work per
re-run. See [GUI reactive performance](design/gui-reactive-performance.md).

New isolated runner, adoption, retained-verification and combined-check worktrees
use the OpenCode native API under `<canonical-project-root>.worktrees`. The canonical
root is the OpenCode project root, not the current participant checkout or plugin
data directory. Record and reuse the native API's returned directory, including a
collision-adjusted leaf. Existing recorded paths remain authoritative and are not
relocated; shared serial execution stays in its current checkout. Follow
[workspace lifecycle](.agents/docs/workspace-lifecycle.md) for native review,
recovery and non-forced cleanup.

Always auto-fix formatting and lint as part of checks. Use `bun run verify`
(`bun fmt && bun lint --fix && bun fmt && bun check`) plus relevant behavior
tests. Commit mechanical fixes with the change; do not ask a model to repair
formatting or fixable lint failures. For runtime-managed workers, the runtime runs
this acceptance pipeline after completion; do not duplicate it between edits.
Verify the changed flow in the running product. Default to zero new tests.
Add lasting coverage only for a consequential regression existing tests would
miss and that merits catching again. Strengthen the closest existing assertion
when possible. A useful assertion fails on the original bug or a realistic
behavior-changing mutation, then passes on the fix. Direct reviews and local
development run their own checks once the coherent change is ready.

## Commits and the remote

Write atomic Conventional Commits (`type(scope): summary`), one coherent
change per commit. Never add AI attribution or `Co-Authored-By` trailers.
Commit only as the workspace's configured git identity: pass no
`-c user.name`/`-c user.email`, `--author`, `GIT_AUTHOR_*`/`GIT_COMMITTER_*`
overrides and no fake dates. Keep signing as configured; never disable it with
`commit.gpgsign=false` or `--no-gpg-sign`. Signatures make commit SHAs
non-reproducible, so runtime code must memoize or compare tree OID plus ordered
parents, never rely on recomputing an identical commit SHA.
The remote is `github`; push `main` there when work is done and its checks
pass. Do not rebase or rewrite recorded history: the runtime stores commit
SHAs in integration proofs and plan artifacts, so reconcile with merges.
Change identity lives in git notes on `refs/notes/lazers`; after pushing `main`,
also push `refs/notes/lazers` (`git push github refs/notes/lazers:refs/notes/lazers`).
Bare `git push` is never reconfigured by the runtime.

## Server bundle

OpenCode loads the server plugin from `dist/server.js` (package export `.`), a single
bundle of `src/` with dependencies external, plus worker scripts beside it
(`processor.js`, `repo-worker.js`, `decision-worker.js`). Editing `src/` does not reload
live plugins, but OpenCode watches the compiled bundle: writing `dist/server.js` can
activate it immediately. Finish checks and review before building into the live
checkout. Run `bun run build:server` (or `bun run build` for GUI too), then confirm
the active service; explicitly reload the service when needed.
`bun run build:server --watch` rebuilds on every source edit for hot reload. New worker
threads must be added to `scripts/build-server.ts` and spawned via `workerURL`
(`src/worker-url.ts`). Generation is the bundle's content hash.

## Product cost basis

Product costs and estimates use configured ordered price sources, independent of execution provider or subscription. Initially offer OpenRouter then OpenCode by default, reusing access configured in OpenCode. Skip unavailable sources. A missing applicable price is a defect to investigate; when no source prices a model, omit the price UI rather than showing unknown. Preserve chosen-source provenance, exact execution provider/model/effort and measured tokens. Published zeros require source support; session-reported charges are diagnostics, not market rates. Refresh reprices unchanged usage. Price lookup does not authorize inference.

## Development and verification servers

Before launching or restarting a development, preview, documentation, Storybook, application, or networked verification server, load and follow `$portless-dev-servers`. Route project servers through Portless with a stable HTTPS `.localhost` URL. Never silently fall back to a numbered HTTP port. One-shot tests without a listening socket are exempt.

This applies to project-owned servers. OpenCode Desktop and its service are third-party developer tooling and follow the skill's developer-tool exclusion. Project previews inside them still use Portless.

### Verification in this repository

Architect owns worker coordination, integration and validation. Check changed behavior
in the regular OpenCode Desktop with the current integrated plugin. Build the GUI
after GUI changes; build and confirm the service after server changes. A full Desktop
window reload requires a user request; never reload automatically for memory or error
recovery. Return reproductions to the worker, integrate its correction and repeat the
affected check. Launch a separate Desktop profile only on explicit user request and
close it and its service when finished. The explicitly invoked `dogfood` skill defines
the external testing procedure; it is not a product agent role or an activation gate.

## Stacked pull requests

Use ordinary Git pushes and a standalone PR for an independent feature branch based on the remote default. Adopt its existing PR into a stack when another PR depends on its unmerged code. For stacked pull requests, use the real `gh stack` workflow and the [repository gh-stack skill](.agents/skills/gh-stack/SKILL.md). Root the stack on the current remote default branch. Use non-interactive commands, submit with `gh stack submit --auto`, inspect with `gh stack view --json`, and merge only with `gh stack merge`. Do not substitute ordinary push or PR creation/merge commands.
