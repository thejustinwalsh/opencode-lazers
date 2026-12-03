---
name: gh-stack
description: Create, adopt, submit, inspect and maintain stacked pull requests for LAZERS using the GitHub CLI gh-stack extension. Use when asked for stacked PRs, dependent PR branches, a stack audit, or a stack merge.
---

# Stacked pull requests for LAZERS

One branch carries one reviewable change. The first PR targets the repository’s current remote default branch. Each later PR targets the preceding head branch. Keep independent changes in separate stacks when they can land independently.

## Locate the repository and stack

Run in the intended worktree. Use a separate worktree if the shared checkout contains other work. These examples use LAZERS’ configured remote, `github`.

```sh
git status --short --branch
git remote get-url github
gh stack --version
git ls-remote --symref github HEAD
gh stack view --json
```

Read the branch from the live `ref: refs/heads/… HEAD` line. Use that name as the trunk below. A local remote-tracking HEAD can be stale. If the extension is missing, its upstream is `github/gh-stack`. Use `gh stack <command> --help` to check flags for the installed version. Use explicit arguments and `--auto` or `--yes` for commands that otherwise open a picker.

If the stack already exists, resume it. In a new checkout, `gh stack checkout <full-pr-url>` discovers a remote stack. Within a tracked stack, use `gh stack checkout <exact-branch>`. An exit status of 2 from `view` can mean the current branch has no local stack. Inspect existing branches and open PRs before initializing.

## Create or adopt the bottom layer

For a **new** branch, fetch the current trunk, create the branch at the fetched tip, then adopt it. Here the verified trunk is `main`. Substitute the observed name and your actual feature branch.

```sh
git fetch github
git branch feat/task-binding github/main
gh stack init --base main feat/task-binding
gh stack checkout feat/task-binding
```

For an **existing** bottom PR, inspect its repository, base, head and draft status with `gh pr view <url> --json baseRefName,headRefName,headRefOid,isDraft,state`. Verify its scope against the trunk. Use `gh stack init --base main <existing-head>` to adopt the existing local branch when there is no current stack. Inspect the result with `gh stack view --json`. A bottom PR that targets an unrelated feature requires resolving the dependency before adoption.

Implement and verify the bottom layer. Stage the exact paths and commit with the configured identity. To extend it, check out the current top, then add a named child.

```sh
gh stack top
gh stack add feat/task-cache
# Edit the child, run bun run verify and focused behavior tests.
git diff --check
git add <changed-paths>
git commit -m "feat(runner): track cache lifetime for the bound session"
git diff --stat feat/task-binding...HEAD
```

Repeat for each dependent change. Record the outcome and acceptance evidence per layer. Check migrations and fallbacks at the layer where they first take effect.

## Submit and verify every PR

Fetch and inspect the remote tips immediately before submitting. For each already-published layer, run `git merge-base --is-ancestor refs/remotes/github/<head> refs/heads/<head>`. A nonzero result means the local head is missing published work. Inspect and reconcile it with a merge before publishing.

```sh
gh stack view --json
gh stack submit --auto --remote github
gh stack view --json
```

The extension publishes the branches, creates or updates the PRs and registers the stack. With extension v0.1.0, `--auto` creates new PRs as drafts. Use `--open` only when promoting the stack is in scope because it also changes existing PRs. Use `gh pr edit <url> --title <title> --body-file <file>` for review descriptions. Include each layer’s dependency, changed behavior and tests.

Read the JSON from bottom to top. Verify the trunk, ordered branch names, number and URL for **every** layer. The JSON `base` field is a commit ID. Read the actual base branch from GitHub for each URL.

```sh
gh pr view <url> --json url,state,isDraft,baseRefName,headRefName,headRefOid
git rev-parse refs/heads/<expected-head>
git merge-base --is-ancestor <expected-parent-ref> <expected-head>
```

Require the GitHub head OID to equal the local branch tip. Require the bottom base to equal the verified trunk and every child base to equal the preceding head. For an up-to-date chain, check ancestry against the fetched remote trunk at the bottom and the local parent tip at each subsequent layer. A missing PR number or incorrect base is unfinished publication. A failed submit can already have pushed branches or created PRs. Inspect local and remote state, fix the reported failure, then rerun the same stack submit. Keep publishing, PR creation and stack merging inside `gh stack`.

## Amend a layer without rewriting recorded history

LAZERS stores commit IDs. Add a corrective commit on the lowest affected branch. Carry the parent forward into each child in order. For a trunk update, start by fetching and merging the remote trunk into the bottom layer.

```sh
gh stack checkout feat/task-binding
# Commit the correction and verify it.
gh stack checkout feat/task-cache
git merge --no-edit feat/task-binding
git merge-base --is-ancestor feat/task-binding HEAD
# Repeat on each remaining child, then check and submit the stack.
gh stack submit --auto --remote github
gh stack view --json
```

An empty child advances by fast-forward. A divergent child retains both histories through a merge commit. Resolve conflicts in the affected child and retest its behavior, or abort the in-progress git merge when the intended resolution is unclear. `gh stack sync` performs a cascade rebase and force-with-lease push in v0.1.0. Use the merge procedure here for recorded LAZERS commits. Treat a stale base, divergent remote, stack lock or ambiguous branch as a reason to inspect current ownership and tips. Preserve the branches and the other process’s lock while investigating.

## Merge only when requested

Confirm scope, readiness and required checks on GitHub. Check out a member by exact branch or full PR URL, then inspect `gh stack view --json` again. For an authorized **whole-stack** merge, use the current stack with an explicit repository-permitted, history-preserving merge method.

```sh
gh stack merge --yes --merge
gh stack view --json
gh pr view <url> --json state,mergedAt,mergeCommit
```

Repeat the final read for each PR. A merge queue can accept the request before GitHub merges it. Report queued until each intended PR shows a merge. A bare number resolves as a stack ID before the CLI tries a PR ID. For a partial merge, establish the exact resolved target and included lower PRs before using the numeric form. Leave the stack open if the scope is ambiguous or protection blocks it.
