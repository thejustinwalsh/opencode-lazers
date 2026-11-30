# Test quality

- `run.ts` owns the native worktree, baseline, instrumented baseline, trials and restoration. `instrumentation.ts: ScopedSourceFiles` confines edits there.
- Record incomplete trials honestly; no score from a failed baseline or incomplete attribution.
- Settle owned check processes before restoring files or removing the worktree. Preserve unsettled work and cleanup receipts for continuation.
