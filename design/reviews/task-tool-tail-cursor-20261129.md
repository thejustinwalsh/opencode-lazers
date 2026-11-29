# Task-tool continuation at the list tail

## Reproduction

On main `b94ce117d`, this existing behavior test failed independently of LZ-296:

```sh
bun test --timeout 120000 src/tasks/schedule/live-shape.test.ts
```

Result: four passed, one failed. `queryTaskPage()` threw `Invalid task cursor`
from the test that pages the complete task list, including retired tasks and
explicit state selections. The LZ-296 worker reported the same failure in its
checkout; it was not introduced by the PR execution-home changes.

## Cause and correction

`fillWindowRows()` fills a short start-anchored window with available earlier
rows. This retains a full reading window near the list tail. `queryTaskPage()`
incorrectly required the continuation marker to occupy row zero. A valid marker
could therefore fail validation on the final page.

The tool now finds the marker within the bounded window and removes everything
through it before selecting the next page. Earlier filler rows do not repeat;
an absent marker still fails. Query-bound state-selection cursors retain their
existing validation. The shared window-fill behavior is unchanged.

## Checks

The added tail-continuation regression failed before the correction. After it,
the following checks passed: 20 tests, 225 assertions across four files.

```sh
bun test --timeout 120000 src/tasks/stream-query.test.ts src/tasks/schedule/live-shape.test.ts src/streams/windowing/fill.test.ts
bun test --timeout 120000 src/tasks/detail-read.test.ts
bun run verify
bun run build:server
git diff --check
```

The regression covers both task orderings, page sizes one and three, the exact
ordered result without duplicates, and an empty continuation after the last task.
The existing state-union and complete-list tests cover selection binding, filters,
retired tasks and counters. These are task-tool checks, not a new claim about
pixel-position retention in the Tasks panel.

## Native observation

After the integrated server build, Architect used Code Mode to page the registered
`lz-query-tasks` tool with `state: "all"` and `limit: 37`, following its returned
cursors. Each ordering, `recent` and `schedule`, returned seven pages containing
250 distinct tasks against a reported count of 250, with no repeated task,
repeated cursor or tool failure. No task payloads were printed and no queue state
was changed by this check. A separate read-only source-level probe of the live
database returned the same counts; it is distinct from the registered-tool result.
