# Product verification

- `probe/` stores probe runs separately from implementation attempts; `resources/` owns temporary fixtures and cleanup.
- Exercise the actual product path. Distinguish a product failure from an environment blockage; retain actionable results for correction and reprobe.
- `opencode/owned-launch.ts` owns profiles/services. Its `ProcessIdentity` includes process start identity; PID existence alone does not establish ownership. Required scripts ship with the product.
