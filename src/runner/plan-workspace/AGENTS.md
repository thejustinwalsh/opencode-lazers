# Plan workspace

- Keep the plan's submitted base, integration target and home checkout distinct. A forward-moving target does not invalidate retained work.
- Check a home's branch when executing in that shared checkout, not when recovering an isolated attempt or its Architect.
- Worker worktrees integrate into the plan's target branch, including PR branches; never infer the target from today's `main` or cwd.
