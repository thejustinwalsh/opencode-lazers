# Choose a delivery mode

Choose by whether outcomes ship as one PR, stand alone, or need another change's unmerged code. Local integration is the default; explicitly request GitHub PRs or a stack. The [GitHub delivery guide](../../src/guidance/planning-github.md) covers setup and operations.

| Choose this when | Request | Checkout and PR shape | Review and landing |
| --- | --- | --- | --- |
| **Shared delivery:** changes ship as one combined outcome. | Ask for one PR from a shared checkout. | Workers take turns in the Architect's checkout; the Architect integrates and verifies the combined result. | Review and land the combined result as one PR. |
| **Independent PRs:** each outcome stands alone; none needs another's unmerged work. | Ask for a separate stand-alone PR for each outcome, based on the remote default branch. | Each outcome gets an isolated worktree and its own PR. Independent work can run concurrently even when files overlap. | Each PR has its own review and can land separately. File overlap alone does not make work dependent. |
| **Dependent PRs:** an outcome needs another's unmerged code. | Ask for a stack and identify each dependency and whether any layers must land together. | Each outcome gets an isolated worktree and PR in a linear stack; each child targets its immediate parent's branch, with the stack rooted at the remote default branch. | A child can start before its parent merges, but only from the parent's reviewed and Architect-accepted commit. The parent's PR remains open and has its own review. A stack lands in bottom-to-top prefixes: a ready bottom PR can land alone only when its planned policy permits it. Honor any planned `together` group; readiness alone does not override that policy. |
