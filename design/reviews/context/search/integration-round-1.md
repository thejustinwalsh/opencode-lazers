# LZ-316 integration review, round 1

Review `f1317af5-19fe-4334-a556-ea9d97748557`, staged candidate `e7b54fbc8`,
target `main`, supplied range `2d48ba802..e7b54fbc8`. Reviewed the participating
source-search change against its composed main parent `4e217901d`; unrelated
Automata/runtime changes were not reimplemented.

## Findings and decisions

| Finding                                                                                   | Observed consequence                                                                                                 | Repair                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rankSymbol` accumulated lexical weights without a match-class bound.                     | A 12-term lexical query scored 1,520, ahead of the actual literal at 1,250.                                          | `4bd59c681`: cap lexical scores below the lowest literal score. Capped lexical ties retain deterministic ordering.                                                                                     |
| `currentSourceFiles` and `currentRepoMap` read the participant directory's stored filter. | A participant-local permissive row overrode the canonical project's exclusion and returned the excluded source.      | `d14d95a77`: share one selection function, using the canonical project for profile/filter authority and the working checkout for current files/default derivation. Existing frozen maps are untouched. |
| Context-tool fixtures did not perform current required installation.                      | Four declared regressions failed with missing `runner_integration_reviews`, before reaching their source assertions. | `4bd59c681`: initialize through the real required installer, preserving assertions. Both integration-review and context-search startup participants remain registered.                                 |

Additional regression coverage rejects binary/invalid UTF-8, ignored and symlinked
source, including replacing a previously returned file with an external symlink.
Expansion rejects a mismatched parser version even when its reference checksum is
valid. Existing tests cover content/revision/worktree/filter staleness, confidential
paths, paging, byte bounds, direct expansion, frozen-map separation and permission
revocation. The feature fixture now exercises `nativeContextPermission`, not only
a direct Boolean permission stub (`abe3d6b4d`).

## Commands actually run

All four declared checks selected; none omitted or uncertain. No combined check was
declared. Final outcomes:

| Command                                                             | Result                                                                                                          |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `bun run verify && git diff --check`                                | Exit 0; formatter/linter autofixes enabled, no type errors. Existing unrelated lint warnings remain.            |
| `bun test --timeout 120000 ./test/context/search/`                  | Exit 0; 14 pass, 61 assertions.                                                                                 |
| `bun test --timeout 120000 src/context/ src/code-review/symbols/`   | Exit 0; 59 pass, 274 assertions.                                                                                |
| `bun run build:server`                                              | Exit 0; built only this review worktree.                                                                        |
| `bun test --timeout 120000 src/storage/installation/ test/upgrade/` | Exit 0; 11 pass, 105 assertions, including genuine legacy upgrade, rollback and integration-review composition. |
| `bun test --timeout 120000 src/tool-input.test.ts`                  | Exit 0; 13 pass, 690 assertions.                                                                                |

Failure history, not intermittent:

- Feature suite initially passed 10 tests. Adding the long-query reproduction
  produced 10 pass/1 fail; after repair and safety coverage, 13 passed.
- Adding the canonical-filter reproduction produced 13 pass/1 fail. Its repair
  exposed the original fixture's mixed `/var` and `/private/var` project keys
  (13 pass/1 fail). Canonicalizing fixture roots fixed this (`fac6df62a`), with
  14 passing tests.
- Wiring the native permission adapter exposed the fixture's invalid session ID
  `search` (2 pass/12 fail). Using the pinned `Session.ID.make("ses_search")`
  fixed the fixture; the final feature run passed all 14.
- Declared context/symbol regressions initially had 55 pass/4 fail from missing
  integration-review installation. After fixing the fixture, both reruns passed
  all 59. Quality passed all three runs; both build runs and both upgrade runs passed.

Scoped `lz-fallow-audit` before and after repairs returned pass, zero introduced
errors/warnings. Its inherited `ProjectIndex.taskContext` complexity finding was
left unchanged: these fixes do not alter that method or justify an unrelated refactor.

## Limits and environment

Darwin, Bun `1.4.4-canary.1`; existing installed dependencies and configured Git
identity/signing were used. No new SDK, home configuration or environment override
was installed. Native permission assertions are exercised through the production
adapter with an Effect fixture, not a live Desktop session.

The existing README's retrieval measurements were inspected, not rerun or
independently reproduced here. They explicitly report slower retrieval than native
grep/read and no token, task-outcome or cost saving. Parsing runs in the existing
owned worker; source selection, matching/ranking, SQLite writes and token counting
remain bounded request-side work. No new owner, background indexer or execution
loop was introduced. No canonical-root build, service reload, push, Desktop session
or private user data access was performed.
