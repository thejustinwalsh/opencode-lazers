# Roll out delegated-agent capacity

A delegated execution must fit every configured ceiling: **Global total**, its project's **Project concurrency limit**, and its stable plan-home **Branch-root override** override or inherited root default. Global/project values share `lazers_settings`; root overrides are keyed by project and the physical plan-home path. Unset values add no ceiling, and a root override of `null` explicitly adds no root ceiling. Clearing that override restores inheritance from the current root default. Lowering a value does not interrupt admitted work; new work waits until capacity becomes available.

Capacity includes runtime Implementors and Auditors and native helpers launched by other non-Architect LAZERS sessions, such as a plan owner or a counted helper. Scheduled workers cannot delegate: native `subagent` is denied to them. Direct Architect planning, research, and review children are exempt. Multiple plans on one plan-home share its root count; ephemeral worker worktrees and PR attachment do not change it. Queued runtime tasks remain in the task plan; counted helper calls wait at their tool boundary. No worktree is removed or recreated to enforce the limit. The registered producer contract is [Delegated capacity Settings](../../design/settings-agents/consumer-contract.md).

## Rollout probe

Run the focused capacity tests first:

```sh
bun test --timeout 120000 src/runner/capacity/ test/delegated-capacity/ src/runner/delegated-agent-capacity.test.ts src/runner/roles-capacity.test.ts
```

These automated checks use deliberate fixtures and do not replace the live rollout
probe. Then use a disposable project in OpenCode Desktop:

1. Use the registered Settings consumer contract to set a global ceiling, a project ceiling, and a root default; add a project/root override and read back configured source, inherited value, effective bounds, and usage.
2. Create more independent, dependency-eligible task work than the tightest ceiling. Confirm no applicable scope oversubscribes, overflow remains queued, and `lz-inspect-plan` identifies the limiting scope.
3. Submit plans with one shared plan-home and with separate plan-homes. Confirm plans sharing a home count together and a different root/project can use eligible capacity.
4. With scheduler capacity full, launch a direct Architect research/review child and confirm it remains outside scheduler accounting. Separately launch a helper from an admitted scheduler worker and confirm it waits when its applicable root/project/global ceiling is full.
5. Complete one active agent. Confirm eligible work is woken without reload, priority is retained among eligible requests, and no active worker is interrupted or restarted. Finish one native helper and confirm its waiting peer can start.
6. Lower a ceiling below current active usage. Confirm existing agents finish normally and no replacement starts until every applicable scope has room. Clear the root override to restore the current root default; clear global/project values to restore their configured defaults.

Record the configured/inherited/effective limits, active/waiting counts, limiting scope, and observed wait/refill reasons. The probe is successful when no scope oversubscribes, overflow remains recoverable, and eligible queues on other roots/projects make progress.
