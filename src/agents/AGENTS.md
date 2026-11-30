# Agent composition

- `system-composition.ts` and `request-composition.ts` compose packaged defaults; preserve user configuration rather than replacing it.
- Project extensions are delivered by `../projects/agent-instructions/`, including worker worktrees.
- Product agent prompts govern native sessions. Repository operator instructions and external CLI handoffs are separate; do not package operator history into agent prompts.
