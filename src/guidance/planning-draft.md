## Drafting and hardening a plan

**When.** The ask needs a few tasks or a large effort. A simple ask is tasked directly; do not plan it.

**Draft.** Write the plan as complete task drafts, each in the shape `lz-submit-task` takes, with a stable `draftID`. Add a dependency only for implemented behavior or an API the successor needs; roadmap order, shared context and registration files alone are not dependencies. Scope independent features to their actual responsibilities so isolated workers can run concurrently. Write the ask as you understand it, your assumptions, and any decision you cannot make yourself. Name the delivered output. Reuse project checks and describe the action and result to verify in the running product. Existing checks and a live observation can complete the task with zero new tests.

**Plan GitHub branches.** Give each independently reviewable outcome a landing task and branch. Draw only the dependencies that need unmerged code. For example, a schema change, its API consumer and the UI that calls that API form three layers. A separate settings change can start alongside the schema change even when both edit the same registration file. Use isolated worktrees and list the actual edit scopes. Set the UI’s reviewed parent to the API task so it can start before the API PR merges. Read the packaged `lz-gh-stack` skill for publication and merge scope.

Ground material claims in the relevant source and give each task observable acceptance. Preserve settled product decisions and resolve routine implementation or scheduling details yourself.

Save the drafts with `lz-plan-draft` and `action: "store"`. If the owner authorized execution and the plan is actionable, continue with `lz-plan-task`. Use the returned breakdown and link when sharing the plan. If the owner requested a plan first, or a material decision remains open, present it for their response. The owner can request review, revise the plan, or say “just task it” from any open state. A brainstorm guide is available for unresolved directions or tradeoffs.
