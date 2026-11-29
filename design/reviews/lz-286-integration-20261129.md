# LZ-286 discussion integration

## Reviewed source

Accepted task artifact: `eaf28b6ed4f895ffd19050206d4a65c8e43445e2`.
Verified composition: `7a0e1e79f0ad625c518e09c3e1a942f495daadcb`.

Independent review cleared the unplanned-draft routing repair. Registered RPC
authorization validates the native session and project read permission before
routing. Planned tasks keep their plan owner; invalid owners return typed
unavailability without fallback. Unplanned tasks use a validated current
Architect or, from worker screens, the same-project and same-directory
task-origin Architect. Native ID, agent and archive checks remain effective.
The route does not list, create, adopt or prompt sessions.

The retained composition was merged with current main and the corrected
artifact. Its only conflict was adjacent database module entries; both
discussion and symbol owners, generations and table lists were retained.
Main fast-forwarded to the exact verified composition.

## Composition checks

- Frozen dependency installation passed without dependency changes.
- `bun run verify` passed: formatting unchanged, 1,647 files linted with
  non-failing warnings, both read checks passed, 1,559 files typechecked.
- Discussion, integration, analysis, comparison, symbol, retained UI, registered
  reading, lifecycle and task-link tests passed: 202 tests, 1,180 assertions
  across 48 files.
- GUI build and bundle evaluation passed: 1,208 modules. Vite reported an
  `inlineDynamicImports` deprecation warning.
- Server build and `git diff --check` passed.
- No mechanical or semantic changes were needed during these checks.

Runtime combined verification subsequently accepted the same artifact. Its
broader Fallow comparison retained 19 errors, 12 warnings and 38 inherited
findings against the older composition base, with no findings in the discussion
module. The [existing attribution review](lz-286-fallow-reconciliation-20261128.md)
separates that broader cleanup context from this delivery; no suppression or
additional cleanup scan was added.

Task and whole-plan integration were recorded against pushed main
`9546d3c8f92e86e38bf52ef0293c09b95cf37524`. Native cleanup completed for both
original producer worktrees. The owned composition was also removed natively,
without force, after containment, cleanliness and live-idle checks.

These are composition checks, not a regular Desktop observation. The root's
post-integration walkthrough remains pending. The independently reproduced
LZ-285 Attempt/Newest `replaceChild` renderer crash is assigned to LZ-303; this
discussion delivery does not claim to fix it.
