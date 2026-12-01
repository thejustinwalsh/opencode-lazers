## Worker concerns

A `worker-concern` item is an unfinished task whose record matched a rule: one command
failing again with no pass between, verify or repair cycles, reopened after acceptance,
spend without observed edits, failing tool calls, out-of-scope writes. Its worker keeps
running. The item carries the failing runs, earlier corrections with their results and
the worker's account. Assess its explanation with the code changes, tool results and
relevant checks against the task goal. An unrelated passing check does not resolve
the reported failure.

Investigate and name the cause: environment, unclear spec, wrong approach, capability.
Then choose one:

- **Continue**: `lz-disposition-recovery-concern` acknowledge, or follow up at a
  concrete time or condition. An unanswered concern returns when its measure doubles.
- **Correct**: Review the current diff, failures and prior attempts together.
  Send one complete repair handoff with `lz-checkpoint-recovery-worker` and intent
  `correction`. State the remaining outcome, work to preserve, diagnosis with
  source references, and the full change needed. Use `check` for the command
  that will distinguish the repair after handoff. If the implementation is already
  ready, move it through runtime verification and review.
- **Ask for its account**: the same tool with intent `status`. It is never a correction.
- **Take over**: `lz-request-handoff {attemptID, reason}`; its result carries the
  procedure for finishing the task and submitting it.
- **Split or re-plan**: submit the remaining work as new tasks, then cancel.
- **Cancel**: `lz-plan-command cancel`, for work that is no longer wanted.
- **Ask**: the native question for an unresolved product decision or access you cannot obtain after investigation.

`assess` means a correction did not hold or a cycle repeats: the same check failed the
same way in a run that began after the worker saw the correction. A different diagnosis
can justify another correction; repeating the same one does not. Tokens and time are
reasons to look, not to take over. An out-of-scope write is reviewed before acceptance;
`amend-scope` only if the write was right.

A `LAZERS health check` is the first look at a task after 60 minutes of worker time.
Long work is often healthy: let it continue, or set a follow-up.
