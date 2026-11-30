# ruNNtime bounded staging

`runntime-0.2.0-e3a5791.tgz` is the real `pnpm pack` output of
`e3a5791666f7f87157d16efd0d42d5b216d94440`, directly atop the previously installed
`625c05e0834753302aef41a122e7121f6c6e3276`. Its package version is still `0.2.0`;
there is no invented release, remote URL or publication.

Source, replayable patch, commands and measurements:
[`contributions/runntime/bounded-staging`](../../contributions/runntime/bounded-staging).

Development installs use the relative archive pin in `package.json` and `bun.lock`.
The existing release stager installs that archive into its temporary package,
then bundles ruNNtime and its dependencies under the actual package version.
Bun cannot resolve a nested relative tarball dependency from a downstream
consumer's working directory. Do not replace this with a registry download of
uncorrected `runntime@0.2.0`. Use `bun run package:release` for deliverable
archives; a raw `bun pm pack` of the development manifest is not installable.

The fresh-consumer regression (`scripts/release-package.test.ts`) builds only
isolated outputs, stages through the production release owner, packs and
installs without scripts, checks exports/assets and native-binary/review
invariants, compares bundled code with the corrected installed package and
executes its reader/binder resource probe. TypeGPU is an explicit runtime
dependency so the bundled library's peer import resolves outside development.
