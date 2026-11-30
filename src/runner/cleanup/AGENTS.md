# Cleanup

- Use recorded native worktree directories, including collision-adjusted names. Remove through OpenCode's native worktree API.
- Recheck current owners, writers and unmerged changes before removal. A missing historical session must not retain clean merged work indefinitely.
- Retain failed cleanup for retry without reversing integration or deleting useful worker changes.
