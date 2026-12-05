---
name: gh-stack
description: Choose standalone or stacked pull requests and operate a dependent GitHub PR stack for LAZERS. Use when publishing a PR, adopting an existing PR as the bottom of a stack, restacking, reviewing or merging.
---

# GitHub pull requests for LAZERS

Follow the [GitHub delivery guide](../../../src/guidance/planning-github.md). OpenCode agents can load the same guide from the LAZERS plugin as `lz-gh-stack`.

Use the `github` remote in this checkout. An independent feature branch off the remote default uses ordinary Git pushes and a standalone PR. Adopt that same branch into a stack when a child needs its unmerged changes. For dependent stacks, use non-interactive `gh stack` commands to submit, inspect and merge as described in the guide.
