# Retention

- `retention.ts` selects database history; `worktrees.ts` inspects/removes native worktrees. These are distinct resource lifecycles.
- Query current references before deletion. Retain active, dirty and unmerged work; retry cleanup of completed work without reopening its task.
- Use the reader worker for history scans and vacuum coordination. Dispose readers and stream handles before replacing their database resources.
