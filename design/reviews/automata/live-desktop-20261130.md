# Automata: regular Desktop observation

Integrated commit: `b03021545`. `bun run build` passed; regular Desktop loaded the new Automata tab without a window reload or separate Desktop profile.

Created `Automata live check · 2026-11-30` through the panel: artifact mode, `openai/gpt-6-luna` with `max`, every minute, a new folder per run. The prompt saved `desktop-check.md` and incremented its previous count. No project files or tasks changed.

| Trigger   | Run ID                                 | Started (Unix ms) | Ended (Unix ms) | Result                         | Input/output tokens |
| --------- | -------------------------------------- | ----------------: | --------------: | ------------------------------ | ------------------: |
| Manual    | `e35150f9-88cf-4967-90d8-0d59b6f1cb2d` |     1796039496287 |   1796039512517 | succeeded; revision 1, count 1 |         11065 / 208 |
| Scheduled | `2e680a84-e33e-4ed6-a3bf-6eb55c84baa1` |     1796039520336 |   1796039538420 | succeeded; revision 2, count 2 |         11863 / 243 |

Both revisions opened in Desktop with their matching run IDs and counts. The second run started without a manual command. The panel showed both finished runs and their artifact. Read-only `automata_runs` inspection confirmed the trigger, selected route, timestamps and null errors.

Paused, then archived Automata `8bf1aca9-66ef-4f1f-b659-0ce2ae286f4a`; its `next_due_at` is null. Both `automata_locations` rows report removed, and both directories are absent. Run/artifact history remains. Archived only the two completed fixture sessions through native `session.update`.

After integration, OpenCode's native `worktree.remove` removed the clean feature worktree with `force:false`; its directory is absent. Existing Architect provider-choice forms and worker model routes were preserved.

Combined checks: **434 tests pass, zero fail, 4,797 assertions across 40 files**; includes 25 native protocol tests. `bun run verify` passes with 122 existing warnings. This observation covers text artifacts and interval recurrence, not a live Architect-kind Automata or binary-file download.
