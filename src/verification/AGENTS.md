# Product verification

- `probe/` stores probe runs separately from implementation attempts; `resources/` owns temporary fixtures and cleanup.
- Exercise the actual product path. Distinguish a product failure from an environment blockage; retain actionable results for correction and reprobe.
- Maintenance preflight checks the recorded process start time and command in `maintenance/process.ts`. A PID alone cannot establish process identity.
