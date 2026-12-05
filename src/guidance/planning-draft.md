## Drafting and hardening a plan

**When.** The ask needs a few tasks or a large effort. A simple ask is tasked directly; do not plan it.

**Draft.** Write the plan as complete task drafts, each in the shape `lz-submit-task` takes, with a stable `draftID`. Add a dependency only for implemented behavior or an API the successor needs; roadmap order, shared context and registration files alone are not dependencies. Scope independent features to their actual responsibilities so isolated workers can run concurrently. Write the ask as you understand it, your assumptions, and any decision you cannot make yourself. Name the delivered output. Reuse project checks and describe the action and result to verify in the running product. Existing checks and a live observation can complete the task with zero new tests.

**Plan GitHub branches.** Give each independently reviewable outcome a landing task and branch. Draw only the dependencies that need unmerged code. For example, a schema change, its API consumer and the UI that calls that API form three layers. A separate settings change can start alongside the schema change even when both edit the same registration file. Use isolated worktrees and list the actual edit scopes. Set the UI’s reviewed parent to the API task so it can start before the API PR merges. Read the packaged `lz-gh-stack` skill for publication and merge scope.

**Harden it yourself first.** Before the owner sees anything: read the code each task touches, check every claim in the draft against it, and write acceptance that a broken result would fail. Fix what you find.

**Clarify material choices.** Check a supplied plan against the code and preserve settled decisions. Ask the owner about unresolved intent, behavior, scope, acceptance or verification choices; group related questions. Resolve source facts, routine implementation and scheduling yourself.

**Store and show.** Call `lz-plan-draft` with `action: "store"`. Reply with the breakdown it returns, exactly as returned, with its link. Do not retype it. If the decision note asked you to classify the ask, pass your size and agent picks as `architectPick`.

**Brainstorm.** Offer one when direction or material tradeoffs remain open, including in a supplied plan. Size alone does not require another interview. The owner chooses; if they accept, read `lz-plan-draft` `action: "guide", topic: "brainstorm"`.

**From here.** The owner's reply decides: LGTM starts the review, a change means a new revision, and "just task it" means `lz-plan-task` now, from any state.
