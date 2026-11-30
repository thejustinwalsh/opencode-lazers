# Source context

- `repo-map-store.ts` caches source maps; `repository-snapshots.ts` handles scoped snapshots; `repo-processor.ts` enables Repomix Tree-sitter compression.
- Architect refreshes source context; workers reuse it and retain normal direct source reads. A map is guidance, not read authorization.
- Run packing and repository discovery through `repo-worker.ts`; do not block the host event loop or reload full history for each task.
