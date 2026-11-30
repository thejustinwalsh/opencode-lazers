# Project settings

- `registry.ts` resolves canonical projects; participant worktrees are not new settings authorities.
- `agent-instructions/delivery.ts` delivers project prompt extensions into worker sessions/worktrees. Preserve user routes, permissions and request settings when applying defaults.
- `profile-runtime.ts` selects the project's own install/check commands. Setup guidance and runtime execution must read the same stored profile.
