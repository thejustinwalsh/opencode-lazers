# Changes

- `comparisons/` owns source revisions; `structural/` owns Difftastic WASM. An analysis identity keys exact inputs, not permission to continue work.
- Keep absent files distinct from empty files. Cancel obsolete per-file analysis; retain ordinary line diffs when semantic analysis fails.
- `ui/loading/` owns navigation and loading arbitration. Render code with OpenCode theme tokens; do not substitute line numbers for loaded content.
