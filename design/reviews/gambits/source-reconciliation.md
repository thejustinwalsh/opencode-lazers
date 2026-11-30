# Gambit inventory source reconciliation

## Source authority

`GambitService.inventoryFor` reads `currentRepoMapSource` for the selected live Architect
checkout. A confirmed project profile wins, then that checkout's stored source filter, then the
derived default. The frozen plan orientation map is not used as current package evidence.
Inventory snapshots retain the selected source definition, its origin-derived inputs, workspace
path, Git root/common-directory identity, HEAD when available, manifest/lock/source hashes and a
stable inventory hash.

`src/context/repo-map.ts` keeps the orientation map TypeScript-only. Its derived source-root
discovery and non-Git fallback now also see JS-family files so Gambit can extend the same derived
source roots to `.js`, `.jsx`, `.mjs` and `.cjs` without changing which files the orientation map
renders. Profile filters can select any extension as before.

## Observed inventory

The scanner reads package manifests and supported Bun JSON, npm, pnpm and Yarn lockfiles only
through the current project index's read permission. It associates import/export specifiers with
the nearest active workspace manifest and resolves a package only when that importer's requested
range identifies one lockfile version. Workspace protocol dependencies resolve from the matching
workspace manifest's declared version. API names are the statically imported/exported identifiers;
source paths and line numbers remain attached to each use.

Test fixture evidence in `test/gambits/gambits.test.ts` exercises a Bun workspace lock, a
workspace-protocol package, a JS source file, exact package versions, imported API names,
representative source, `bun:` built-ins, literal and computed dynamic imports, and CommonJS
`require`. Built-ins and non-package URLs are listed as unsupported versioned-package inputs;
computed imports and `require` remain explicitly unsupported rather than being guessed.

## Limits

- `bun.lockb` is recognized but its binary contents are not decoded; it is reported unsupported.
- Unsupported lock syntax, unreadable/unsafe files, file-count and byte bounds, URL/local package
  references, and computed imports are recorded with a path and reason.
- Ambiguous or missing lock resolutions are not offered to the Builder as version-specific
  candidates.
- API evidence is lexical import/export evidence, not a claim that an imported API executes at
  runtime. Dynamic module expressions cannot be statically resolved.
- Git-less trees have `sourceIdentity: "unavailable"` and null Git root/common-directory/revision;
  no commit identity is synthesized.

Candidate payloads retain immutable local inventory/worktree/version provenance and HTTPS research
citations. The candidate schema has no effectiveness field; new records are unevaluated, not
positively scored.
