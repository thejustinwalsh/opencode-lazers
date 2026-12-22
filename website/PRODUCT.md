# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Brief-pinned: static Preact + Vite site in `website/`, StyleX for styling (CSS extracted at build), `@chenglou/pretext` for text wrapping, native scrolling with CSS scroll-driven animations for motion (no smooth-scroll library). Output `website/dist`, portable, no server.

## Users

Developers using OpenCode Desktop who want to plan, track and verify work across coding sessions. They can explore the panels with sample data before installing the plugin.

## Positioning

Judgment and task state are separate. Architect makes decisions that need context; the runtime owns scheduling and lifecycle transitions, and routine transitions do not call a model. A worker report is not acceptance, and LAZERS does not merge or publish because a worker says it is done.

## Operating Context

- Runs inside OpenCode's service and Desktop; no separate LAZERS service.
- The site demonstrates Tasks, Radar, Trajectory and Agents using the native Rune panels. Check labels and actions in `../desktop/rune/` before changing copy.
- Independent tasks can run in parallel in isolated worktrees even when files overlap. Shared checkout work runs serially. Use gh stack for dependent pull requests.
- Derive the plugin version and Desktop target from the root package manifest. Follow `../docs/how-to/install.md` for fresh global installs, project configuration and upgrades.
- Cost estimates depend on measured usage and configured price sources; missing usage or prices stay unknown. The provider budget indicator reports usage and does not enforce a budget.
- "Scheduler" is the runtime's scheduling role (`docs/reference/contributor-contracts.md`); the docs call the whole thing "the runtime".

## Brand Commitments

- Name: LAZERS (all caps). Repository: https://github.com/thejustinwalsh/opencode-lazers.
- Supplied art: `design/cat.png` (pixel cat with cyan and magenta eyes), `design/marks.png` (flag, halftone corner, sparkle, speed stripes).
- The marketing site is separate from the LAZERS Desktop panels and their DESIGN.md.

## Evidence on Hand

README, install guide, workflow explanation, first-task tutorial and user-controls reference in `../docs/`. No testimonials, users, benchmarks, pricing or adoption numbers exist; do not invent them.

## Product Principles

1. You set the goal and decide when to publish.
2. Judgment goes to Architect; state transitions go to the runtime.
3. Evidence over claims: checks, attempts and usage are recorded; unknowns stay unknown.
4. Live inside OpenCode, not beside it.

## Accessibility & Inclusion

**Assumption:** WCAG 2.2 AA. Brief requires reduced-motion parity, keyboard navigation, real HTML text, and original text available to assistive technology when enhanced layout runs.

## Live panel demos

The four tutorials share one Rune WebAssembly runtime. The playground stages the plugin with offline sample data. The most visible tutorial plays, with a margin to avoid switching back and forth. Click or tap to take control. After 90 seconds of inactivity the walkthrough resumes. Respect reduced motion.

Run `bun run playground` in `website/` before `bun run build` for the production experience. Without the Rune assets the site uses the Solid replay fallback. Verify the shared player in a browser, including panel switches and touch takeover. Keep captions in `src/demos.ts` aligned with `demo/stories/`. The build checks them for consistency.
