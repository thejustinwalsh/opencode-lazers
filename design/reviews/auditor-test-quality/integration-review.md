# Auditor test-quality integration review (2026-11-30)

> **Historical receipt, superseded.** Everything below this note records the
> first composition (`ba63e11cd` with artifact `4871b3faa`) and is not proof
> for the current candidate. Managed integration review
> `02b89ba0-0161-4b22-9609-997bdcf5f5b0` reviews the current candidate
> (`84107380a..da59eba1a`, artifact `cb2100a30`), and its report holds the
> current check results. Since this receipt:
>
> - `1197348fe` repairs remaining limits 1 and 4 below: `run()` marks a
>   command unsettled before storing its `process:<id>` facts, and a failed store
>   still stops trials and retains the worktree; a cancel after the last trial
>   stores incomplete summaries with no ratio. `cb2100a30` extracts the
>   redundancy status without changing behavior.
> - `e39cf8482` and `da59eba1a` compose those repairs with current `main`.
> - Limits 2, 3 and 5 still stand: launch-failure over-retention, refusal of a
>   missing file, and manual-only recovery after a crash, with no process
>   identity beyond the stored receipt facts.
> - The npm-fixture skip below came from that earlier run; the managed review
>   reports its own runs.

This review was performed by the registered Auditor role, from OpenCode session
`ses_dd69ab588ffe89sN7EGwO4IT7T`, inside this integration worktree. It
qualifies the Parent's composition only. It records no Desktop observation, no
integration-review database entry and no runtime acceptance.

## Source composition

| Field                | Value                                                                                                                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Integration worktree | `/Users/tjw/.local/share/opencode/worktree/b5da4c/review-auditor-test-quality-integration-20261130`                                                                                                            |
| Branch               | `integrate/auditor-test-quality-20261130`                                                                                                                                                                      |
| Reviewed composition | `ba63e11cdbd5412391bb4f908fc278f3ac4b4ba5` (merge)                                                                                                                                                             |
| Main parent          | `73288aa8c71fa267c6f37b63613b3f329b2c65d5`                                                                                                                                                                     |
| Worker artifact      | `4871b3faadae0ec42e286dab832ed47da28c460d` (LZ315, task `8d90fd2f-d9ce-4bd7-801f-71d959480821`), worker worktree `/Users/tjw/Documents/ChatGPT/opencode-lazers.worktrees/cd52c984-294a-4646-b7a5-4be8bf0caeab` |
| Final commit         | the commit that adds this file (child of `ba63e11cd`)                                                                                                                                                          |

The merge changes 24 paths relative to `main` `73288aa8c`.

- **Byte-identical to the worker artifact:** 22 paths. These cover the Rust
  `mutate` op and Cargo files, the WASM modules and `ARTIFACT.json`,
  `src/audit/test-quality/*`, `fallow-worker.ts`, `wasm-analyzer.ts`,
  `tools.ts`, `auditor.md`, the README and the tests.
- **Composed:** two paths.
  - `docs/reference/contributor-contracts.md`.
  - `src/index.ts`. Relative to `main`, this diff only extracts the existing
    profile native-workspace adapter into one `nativeWorkspace` value. The same
    value is passed to `registerAuditTools` and to `registerProfileTools`.
    Current `main`'s other wiring, including the recovery producers, is
    unchanged.
- **Dependencies and toolchain:** `package.json` and `bun.lock` are unchanged
  from `main`. The existing `node_modules` was used, so no install was needed.
- **WASM assets:** the SHA-256 digests match `ARTIFACT.json` and the reviewed
  worker artifact.
  - `fallow.wasm`: `461e51351f38211228662fae81ba87d2e23cb8199276407877c726af819b368c`.
  - `fallow-threads.wasm`: `b9dda36bb1566bde14f1885793041e0d9beeb2968cafc07abd917aeaf40b9f7d`.
  - No license or vendored-notice file changed. Rust and WASM were not rebuilt.
- **Excluded:** no 305 or `858` code is included.

## Source review

The Auditor reviewed `adce8a1a9`, then the repairs `6625d9e9a` / `dc54822cb`
and `33b308d1c` / `4871b3faa`, and found no blocking defect. These points were
confirmed:

- **WASM path:** byte-range line filters are consistent with the vendored
  mutation spans. The mutate op only reads, and there is no native fallback.
- **Process execution:** every command uses the existing `runCheck` with
  process-tree cleanup. Settlement is decided by the shared
  `checkResourcesSettled`.
- **Unsettled processes:** a cancelled or unsettled receipt is stored as
  `process:<id>` and stops further trials. The instrumented worktree and its
  receipts are then retained, with no restore, reset or removal under a
  possibly-live writer.
- **Evidence rules:**
  - No score is given without measured execution of the mutated source.
  - No score is given when cleanup has not settled.
  - Summaries are stored only after cleanup.
  - A failed baseline keeps its own record with no ratio.
- **Scope and lifetime:**
  - File names and line-filter keys are canonical, and filters bind to the file
    they name.
  - Symlink aliases are refused.
  - When the registered tool is interrupted, it waits for cleanup before the
    interruption completes.

## Remaining limits (not blocking)

1. **Ordering on a failed history write.** In `run.ts` `run()`, an unsettled
   receipt's `process:<id>` section is stored before the id is added to the
   unsettled list.
   - If that history write fails, the command is not treated as unsettled and
     later trials continue. Cleanup could then reset or remove the worktree
     under processes that may still be running.
   - This needs an audit-storage failure first. The fix belongs to the LZ315
     worker: record the id before writing.
2. **Over-retention on launch failure.** A `runCheck` failure before launch,
   such as a spawn error or an unwritable receipt path, is treated as unsettled.
   The worktree is retained even though no process started.
3. **Missing requested files.** A missing requested file now refuses the whole
   run instead of skipping that file.
4. **Ratio after a late cancel.** A cancel after the last trial keeps a complete
   ratio while the run state is `interrupted`.
5. **No crash or reload recovery.** A run can stay `collecting` with its
   worktree and test processes left behind. The `workspace`, `process:*` and
   `lifecycle` sections support manual recovery only. Profile proofs share this
   pattern; that is context, not proof that it is safe.

## Checks on the composition

Logs are in
`/private/var/folders/tr/3_qw264x55z9g8391dqb7tb40000gn/T/opencode/gates/tq-integration/`.

| Command                                                                                                                       | Exit | Result                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------- |
| `bun run verify && git diff --check`                                                                                          | 0    | Clean; nothing reformatted or fixed.                                                                        |
| `bun test --timeout 120000 ./test/auditor-test-quality/ src/audit/ src/tool-input.test.ts src/projects/profile-proof.test.ts` | 0    | Two Bun runs: 47 pass in 3 files, then 204 pass and 1 skip in 42 files. 0 fail.                             |
| `bun run build:server`                                                                                                        | 0    | `dist/server.js` sha256 `2ba7383afb922ae968bf963555748ecc1a7e733aded0f1387aa44d0b50e011c1`                  |
| `lz-fallow-audit`, base `73288aa8c`                                                                                           | n/a  | Verdict warn: 0 errors, 3 introduced complexity warnings.                                                   |
| `lz-fallow-report` (inspection, run `549a2234-019c-4137-a1d3-afa44bf3dd1d`)                                                   | n/a  | Completed. Whole-project findings: deadCode 34, duplication 4, health 4322, architecture 5, featureFlags 3. |

The skip is the environment-conditioned real-npm proof: "npm cache lacks the
fixture's packages". It is not a test-quality case.

The three introduced complexity warnings are all in
`src/audit/test-quality/run.ts`:

- `run()` at `:139`, CRAP 64;
- `trials()` at `:313`, CRAP 64;
- `checkAliases`/line-bound helpers at `:475`, CRAP 43.

The whole-project `lz-fallow-report` was taken only on this composition. There
is no separately stored before-report for `main` `73288aa8c`. The diff audit
against `73288aa8c` attributes the introduced findings.
