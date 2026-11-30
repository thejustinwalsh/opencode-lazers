# Ranked source search

Measured 2026-11-30 UTC on Darwin arm64, 10 cores, Bun 1.4.4-canary.1 and ripgrep 16.0.0. The
working tree was `a5816e248`, including the LZ-316 implementation and bounded-read fixes. These
are local retrieval measurements, not OpenCode Desktop timings or end-to-end task outcomes.

## Source reconciliation

| Existing owner                     | Extension                                                                                                                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `currentRepoMap` / `freezePlanMap` | `currentSourceFiles` uses the same authority order: active project profile, stored repository-map source filter, then the checkout-derived default. Frozen plan maps remain separate and unchanged.                           |
| `ProjectIndex`                     | Owns the search service beside named task-context reads and repository snapshots. `lz-source-search` returns ranked hits, stable source identity/range and code context; `lz-source-expand` rechecks a returned hit directly. |
| Code-review symbol parser          | Search batches at most 16 files through the existing Tree-sitter worker and reuses its loaded grammars. Parser facts are keyed by content hash, grammar and producer version, not by a second source authority or call graph. |
| Project `TaskRepository`           | Stores derived symbol facts in the project-owned SQLite database. Facts contain parser output, not source text; the bounded LRU shares compatible facts across worktrees.                                                     |
| Native read permission             | Search checks each selected path before reading it. Expansion rechecks permission and verifies workspace, source selection, revision, parser version, path and current content hash before returning code.                    |

The 2026-11-28 search assessment deferred generic source search from the Gambit proposal. LZ-316
separately authorizes this local retrieval capability; it does not add Gambit delivery, embeddings,
relationships, or history retrieval.

## Fixed-repository measurements

The selected source set contained 900 files and 8,519,822 bytes. The permission callback in this
measurement allowed every path; production calls additionally pay for the host's per-file
permission check. Search output token counts use Repomix's `o200k_base` tokenizer. Native output
counts include all `rg` match lines plus a read of the first match's file around that line (up to 20
lines on each side). The native baseline is intentionally unranked.

| Query                                                           | Ranked search: calls / hits / context tokens / elapsed | Native grep + read: calls / matches / context tokens / elapsed |
| --------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| `currentSourceFiles` (cold index)                               | 1 / 7 / 1,699 / 9,042 ms                               | 2 / 5 lines / 413 / 18.6 ms                                    |
| `Source fact identity conflicts with stored facts` (warm facts) | 1 / 5 / 3,144 / 630 ms                                 | 2 / 1 line / 326 / 17.0 ms                                     |
| `active profile` (warm facts)                                   | 1 / 8 / 2,828 / 568 ms                                 | 2 / 11 lines / 793 / 16.2 ms                                   |

The search returns ranked declaration and body context immediately; expansion is optional and adds
one call. The measured native path used `rg -n -F` over the same selected file list, then read the
first matching file. This comparison is not an apples-to-apples context-quality score: native grep
is unranked, and its one read is narrower than the cold call's seven ranked contexts. It does
establish that this implementation is not a grep-latency optimization. Even warm searches reread
and hash the full selected source set to detect current overlays and check permissions.

The cold call reported 9,042 ms total elapsed, 22,704 ms process CPU, 8,434 ms in parser/index
batches, 21,916 ms indexing CPU, 900 parsed files, and 20,974,218 serialized fact-payload bytes.
The temporary TaskRepository database plus WAL measured 613,888 bytes before indexing; after the
repository closed, `tasks.sqlite` measured 51,032,064 bytes, a net increase of 50,418,176 bytes.
That is about 2.4 times the serialized fact payload. Index RSS snapshots in the cold call were
153,928,616 and 143,639,896 bytes; they are before/after samples, not a peak or a worker-specific
memory bound.

Warm queries still read 8,519,822 source bytes and hit all 900 parser-fact entries, with zero
reparsed files. The index avoids repeat parsing, but the current implementation does not avoid the
freshness read/hash pass. Do not infer fewer model tokens, cheaper tasks, or improved completion
from these retrieval figures.

## Bounds and known limits

- A request selects at most 2,000 files and reads at most 32 MiB total; each source read is capped
  at 512 KiB. Excess sources, bytes, symbol-fact scan limits, denied paths or unreadable paths are
  reflected in partial coverage; parser failures remain explicit per hit.
- Parsing batches contain at most 16 sources. The fact store is capped at 10,000 index entries,
  500,000 symbols and 32 MiB of serialized fact payload, with at most 10,000 symbols and 2 MiB for
  one entry. Fact reads page 100 rows at a time; query scanning stops after 500,000 facts.
- Ranking retains the best 100 candidates; callers receive at most 20 hits (8 by default), with a
  `hasMore` flag but no result cursor. Expansion accepts at most 10 IDs and returns at most 32,000
  code characters per hit. Search context is capped at 8,192 characters per hit.
- Tree-sitter parsing runs in the owned worker. Source selection, per-file authorization, current
  file reads, text matching, ranking, and token measurement remain request work; the worker does
  not make the complete search asynchronous.
- Syntax errors, missing grammars and parser failures remain explicit. A symbol-name match is not
  a resolved call/reference edge. Search excludes confidential paths, traversal, symlinks, files
  with binary NUL bytes, invalid UTF-8 and files outside the current source selection.
- The cold index took about 9.0 seconds on this checkout; warm queries took about 0.57–0.63 seconds
  versus 16–19 ms for the measured native grep/read path. The value delivered here is ranked,
  source-linked context and direct expansion, not lower latency. Larger repositories and host
  permission costs may worsen these figures.

Production-wired regressions cover ranking, direct expansion, immutable map separation, parser-fact
reuse, current worktree overlays, revision/filter/worktree staleness, permission revocation,
confidential paths, syntax errors, page boundaries and response bounds. They prove behavior, not
the measured timing or any downstream completion benefit.
