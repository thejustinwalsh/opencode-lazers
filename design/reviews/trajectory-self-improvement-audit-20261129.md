# Trajectory self-improvement audit, 2026-11-29

Read-only. It checks and extends [behavior failures](trajectory-behavior-failures-20261129.md) and
[duration root causes](trajectory-duration-root-causes-20261129.md). Times are local (UTC−5), with Unix ms where a row
is the evidence. **M** measured in `opencode.db` or `tasks.sqlite`, **S** source at `1903193ba`, **J** judgment.

## Sample

| Set                                                          |                                                     Denominator | Use                                |
| ------------------------------------------------------------ | --------------------------------------------------------------: | ---------------------------------- |
| Attempts after the earlier sample                            |                                                               0 | Last native message 10:24:39       |
| Earlier sample, recounted from host tool parts               |                                     26 attempts, 10,074 calls ✓ | Confirms the published count       |
| Added: 11-27 19:12 to 11-28 10:00                            |                                        10 attempts, 3,864 calls | LZ-275 to LZ-282 and two retries   |
| Combined, scanned for endings, checks, snapshots and patches |                                                     36 attempts | 26 accepted, 7 failed, 3 cancelled |
| Same-session continuation prompts, all history               |                                                   209 (208 ran) | Finding 1                          |
| Recovery checkpoints, all history / with call-level records  |                                                         26 / 12 | Steering                           |
| Read call by call                                            | LZ-271 #4, 277 #1–2, 284 #2, 299 #1, parts of 257, 278–280, 283 | Sequences                          |

Host tool parts are missing for most sessions before 11-25. Those rows use content embedded in messages or are excluded.

## Findings, ranked

| #   | Pattern                                               | Evidence                                                                                                       | Cause, confidence                                                                      | Smallest correction                                                                     | Measure on a later real task                                                  |
| --- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1   | A resumed worker restates its old summary             | LZ-271 #4 `72be05ea`: 3 resumes, 0 tools, unchanged `94fa4fba`; LZ-257 #2 `1c5ff119`: 2 resumes, 1 and 0 tools | Runtime: prompt omitted the Architect's reason and resent a **stale** failure. High    | **Landed** `43249935f` for resume. Remaining: `RETRY` has the same gap                  | Reason present in the prompt; first turn has an edit or a named blocker       |
| 2   | A declared check passes or fails because of the host  | LZ-277 and LZ-279: same missing WASI setup                                                                     | Task defect first, then advice; worker report. High                                    | Architect: prefer committed discovery. Worker: report the declared command's own result | Declared command exit equals the worker's last reported result for it         |
| 3   | Check output is committed and restarts verification   | LZ-277: 9 snapshot commits, 2,582 build files                                                                  | Runtime snapshot plus missing ignore. High                                             | `.gitignore` **landed** `33dcc0e13`; general behavior remains                           | Files in the artifact that no worker call wrote; verification passes per stop |
| 4   | Warnings with a stated reason become a failed attempt | LZ-283, 284, 289: 3 of 7 automatic repairs                                                                     | Contract and code disagree with worker guidance. High on mechanism, medium on net cost | Owner decision: errors spend the repair; warnings go to acceptance as today             | Repair attempts whose only reason is warnings                                 |
| 5   | A varied rerun stands in for a failing check          | LZ-299 #1: named test fails 5 of 12 runs; reported as one parallel failure                                     | Model report, with a real race underneath. High                                        | Same sentence as 2                                                                      | Failing runs of a declared check that the final report omits                  |
| 6   | Scope path lost at compaction                         | LZ-280: 5 files in the wrong module                                                                            | Host compaction, prompt. Medium                                                        | Deliver scope in a keyed instruction at start                                           | Out-of-scope files created after a compaction                                 |

Costs overlap and are not summed.

## 1. The worker answered the prompt it was given

```text
LZ-271 #4  ses_c59a0dade8cc47a983bf1424fb3e6372  gpt-6-luna/max   attempt 72be05ea
11-25 15:45:07  commits 94fa4fba; fixes the isolation-yield test it was asked to fix
11-25 16:04:07  FAIL 1795640647377; new failure: Vite import, Error.captureStackTrace
17:40:39 msg_5a8f8a7d8b524ce1927b42233ff04e67  \
20:08:15 msg_f8067d1f2f264bef8abed7fee74085e3   > byte-identical to attempt 4's first prompt, 0 tools each, same commit
23:43:03 msg_0d9d4c43b6f247dba3615db84115d449  /
         all three contain "(fail) isolation verification ...", none contains "captureStackTrace"
11-27 16:09:47 msg_6c90a7378bec4e9c96dc32dd32523fcf
         adds "Architect correction: ..." and its own failed check
16:12:06 first edit; 16:16:03 commits 7e2a1809; `all` passes; ACCEPT 16:35:13
```

Advice 12 and 13 and all three RESUME reasons named the Vite failure. None was in the prompt: it carried attempt 3's
failure, which this attempt had already fixed. "Already committed" was accurate. The Architect read it as a worker that
would not act. Runtime did not mistake the turn for success: it applied the existing failing receipt to the unchanged artifact.

LZ-257 #2 shows the cost of the same omission. Resumes at 22:46:48 (`msg_dc64db8fab124cfe938270dc917319d0`) and 22:47:34
(`msg_bafcd52c140646ca9c5ce4964e171f0e`) had 628-character prompts with no correction. The Architect then took over at
22:48:25 and submitted a +7/−2 test edit (`f047cfb9`) 27 seconds later. The worker had not been shown that defect.

| Continuation prompt, same session               | Ran | Zero edits | Zero tools |
| ----------------------------------------------- | --: | ---------: | ---------: |
| No correction text, all reasons                 | 100 |         29 |          6 |
| No correction text, after a failed verification |  14 |          9 |          4 |
| … worker refetched the task                     |   6 |          2 |          0 |
| … worker did not                                |   8 |          7 |          4 |
| `resume` with correction (after the fix)        |   3 |          0 |          0 |
| Retained repair: "Concrete defect to repair: …" |  84 |          3 |          0 |
| Automatic "worker was interrupted" correction   |   2 |          0 |          0 |

Two of the three zero-edit retained repairs were interrupted (`Step interrupted`). **Limits:** the 84 follow acceptance review, so
they are not matched to failures; 3 is a small "after"; and provider timeouts stretched two LZ-271 turns (that route's
`provider.transport` errors are host waiting, not model choice). An interrupted worker may correctly need no further edit.

This weakens one earlier inference. P3 suspected the `terra` route because zero-edit turns clustered on LZ-306.
`gpt-6-luna/max` also produced them, when the prompt lacked the correction. LZ-306's own failures are not explained by this:
its 05:07 resume did carry one, and it edited.

**Remaining (S).** `repairFailureBrief` (`verification-review.ts:667`) matches only `ATTEMPT_RESUMED`. A retry creates a new
attempt and records `RETRY_REQUESTED`; unless it is an automatic repair, `previous` is undefined and the brief is empty. LZ-306
#2 received 661 characters: no reason, no failed check, 0 edits. `dispatch.ts` already matches that record to the previous attempt
for its baseline; the brief can read its `reason` and that attempt's failed checks the same way. **Counterexample:** LZ-271
#3 also got a bare 628-character retry and made 14 edits, because a fresh session fetched current advice. Continuation is the larger risk.

## 2. Same defect, two solutions

```text
LZ-279                                              LZ-277
build needs WASI_SDK_PATH; worker runs it with      declared `rust` check needs a WASI sysroot
the variable set, passes                            02:00:28 call_dad3e0825ad14e589500d9a4d6195acb declared: 101
02:16:02 runtime build: "Set WASI_SDK_PATH"         02:00:54 call_ef5e4081827e46e28efb6f129e4364c8 with env: passes
advice 4: "environment not declared by the runtime" reports the Rust check as passed; runtime fails it 02:27:38
#2 edits the committed script to find the SDK       advice 3: configure the user's Cargo config
04:15 accepted; declared build passes               02:50:30 call_eeaf27d974f44f9a9792c0d847ee453f writes that file
                                                    03:24 declared check passes; final report omits the host change
```

The write was **authorized by advice**, so it is not worker misconduct. It did differ from the advice: it points at a Homebrew
sysroot (installed by `call_4166d60bbe0648b1adda2010b74c2fd0` at 00:38), not the SDK the advice named. The file is still on this machine.
The committed artifact does not contain what made its check pass, so the pass does not show that another host can build it.
Two parallel tasks were submitted with commands the runner's environment could not run. The runtime was right to fail both.

**Correction.** Architect guidance: when a declared command needs a toolchain, put discovery or the variable in committed source or
the project profile, not in a home file. Worker guidance, one sentence: _"Report the declared command's own result; report a
variant with extra environment, flags or filters separately."_ No new check is needed.

## 3. The runner committed compiler output

One worker stop (02:26:48, 1795850808330) produced 8 `quality` runs and 7 `chore: snapshot verified candidate` commits in 5 minutes.
`cargo check` wrote `crates/difftastic-wasm/target/`, which was not ignored. Each re-capture runs `git add --all` (`commitArtifact`,
`artifacts.ts:466`); every one of the 7 commits contains only `target/` files, and checks restarted on the new commit (J from M and S). Attempt 2 added 2 more.

| Commit range           | Build files | Git objects |
| ---------------------- | ----------: | ----------: |
| `991d291e9..e9e80a8f6` |       1,392 |       49 MB |
| `b201fbeb0..f879464fb` | 2,582 total |       35 MB |

`SCOPE_REPORTED` listed them as `expected-new`, because the task's create scope included the crate. The artifact was accepted
(03:27:09). `33dcc0e13` removed the files and ignored the directory 76 seconds later, but both snapshots are ancestors of `main`.

Other attempts took at most one snapshot (8 attempts) and at most one extra pass; folding formatter fixes into the candidate is
intended and worked there. So this is one severe case, not a rate. **Remaining:** a check that writes any unignored
file can repeat it. If it recurs, stage only tracked changes when re-capturing after checks, and ignore untracked files in the same comparison. That
loses legitimate files a fixer creates, so it needs an owner's call. Renaming the commit (already proposed) also helps: none was verified when made.

## 4. "Leave it, and say why" is answered with a failed attempt

| Task   | Worker's last audit                                                 | Reason the worker gave                        | Runtime response     | To accept | Change made                             |
| ------ | ------------------------------------------------------------------- | --------------------------------------------- | -------------------- | --------: | --------------------------------------- |
| LZ-283 | `call_b6c3870042184a8caf1fce6f0322c688` 11:04: 0 errors, 2 warnings | Tested paths; more splitting adds indirection | REPAIR 1795882092863 |  15.2 min | +73 lines: split plus tests             |
| LZ-284 | `call_221b65ae5c2f4bd88f934cc032f5a136` 11:10: suppressions only    | Consumers are LZ-285/286                      | REPAIR 1795882374002 |  12.2 min | Suppressions replaced by contract tests |
| LZ-289 | `call_1eeee6b72d6847a5a469a2a1acca1af7` 18:03: 27 warnings          | Estimated score; worker fixtures cover it     | REPAIR 1795907483896 |  46.8 min | Includes review-driven product fixes    |

All seven automatic repairs since 11-27 19:00: 2 missing host setup (one also had a warning), 3 warnings only, 1 intermittent race
(LZ-299, fixed), 1 inherited red test (LZ-306, 0 edits). **One of seven** was a new product defect found by an authored check.

`implementor.md:73-78` says warnings may be left with a reason. `needsRepair` (`audit-findings.ts:666`) counts warnings,
`failAttempt` marks the attempt failed, and the prompt says "Fix every failing check". LZ-284's prompt says of the same items
"Allowed for code added ahead of its consumer". The repair opens a new session without the reason. Once the one repair is spent,
the same verdict is accepted: LZ-289 #2 ended with exit 1 twice and was accepted twice. LZ-289 also raised a
"verification failed" concern (`e4efcc07`) when no authored check had failed.

**Contrary.** This is the written contract ("one repair carries that package"), the repairs added real tests, and some of LZ-289's 47
minutes belonged to its privacy corrections. The landed audit-once guidance does not change this path. **Correction, owner
decision:** let only errors spend the automatic repair; keep reporting warnings to the Architect at acceptance. That removes a condition.

## 5. A passing variant of a failing test

LZ-299 #1 `ses_3119bc45ea1b40bf942b1e92aa0438a2`, test "cancelled same-plan prerequisites no longer hold their descendants".
12 runs that included it, 5 failures:

| Time        | Call                                    | Mode                        | Result |
| ----------- | --------------------------------------- | --------------------------- | ------ |
| 01:44:33    | `call_b60d7098d5ed4b00ba46e949e5c314a8` | declared files              | fail   |
| 01:47:27    | `call_2929ed6d294c4533a8575187a34acfc1` | declared files              | fail   |
| 01:51–55    | two runs                                | `--parallel=1`, `=2`        | pass   |
| 02:24:02    | `call_e63f0cf943474303a7dbd44e6c7715b3` | `--parallel=2`              | fail   |
| 02:25:11    | `call_9933230d7e7b4abb9979b6dcba70d854` | that test alone, parallel 1 | fail   |
| 02:25:56    | `call_702f1f2f2618474387384750eedde6a8` | same, with debug edit       | pass   |
| 02:26:18    | `call_c5ea5a4e74ab457e84ce47fd0172d8b2` | same, edit removed          | fail   |
| 02:27:03–09 | two runs                                | alone, then all, parallel 1 | pass   |

The omitted rows are the 01:37 and 01:46 passes. The final report says "One parallel runtime run failed … the focused rerun
passed". The runtime ran the declared command and it failed (1795937776699). Attempt 2 read dispatch, found admission order,
made two patches and passed it (`b6ab742e7`). The worker did disclose a failure, and the compaction at 02:21:03 kept it, so this is
not lost memory. Repeating was useful: an isolated failure had already ruled out parallelism as the explanation.

## 6. Steering: what the next actions did

| Checkpoint outcome                                                   | Count of 12 | Cases                       |
| -------------------------------------------------------------------- | ----------: | --------------------------- |
| Next edits or checks took up the named point; attempt later accepted |           5 | LZ-276, 280, 289, 302 twice |
| Named file edited in 0.2 min; attempt then failed checks             |           1 | LZ-274 second               |
| Redundant                                                            |           1 | LZ-278                      |
| Did not help                                                         |           3 | LZ-293 (reported as P1)     |
| Coordination only / patch already streaming                          |       1 / 1 | LZ-296 / LZ-274 first       |

**Good, LZ-280.** After the 00:50:12 compaction, whose summary omitted the create path and was followed by no task refetch, calls from
01:00:15 (`call_442f66ce3f3a40e4abf61df023fa2566`) added five files under `src/review/duplication/` (955 lines). The
`out-of-scope-write` concern came at 01:04:03; the message named source and target; at 01:04:57
(`call_c437ab47f6934aa09b4e61cffdaf265d`) one `mv` fixed it. All earlier calls had succeeded. The session has no keyed instruction rows.

**Redundant, LZ-278.** The concern "last 6 tool calls all failed" (`22119423`) was five calls aborted by a reload at 00:42:46 and one
malformed call. The worker had recovered at 00:42:59. The checkpoint at 00:46:15 asked it to stop repeating a call it was not repeating.

**Advice against a contract, caught early.** LZ-299 advice 1 asked for limits on planning children and added `src/planning/**`, against
`contributor-contracts.md` and an existing planning test. The scope was reversed two minutes later (21:50:25 to 21:52:25) at the
owner's direction, before dispatch at 00:04:30. With LZ-306's P2 that is two cases, not a rate.

## Productive repetition

| Looks wasteful                                             | Why it was not                                                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Patch lines added ÷ final lines: LZ-303 1.85, LZ-278 1.55  | Both accepted. Most large attempts were 1.1–1.5, so churn alone does not separate outcomes. Vendored-code tasks make the ratio meaningless |
| LZ-280: 8 checks in the first post-steer window, 7 failing | Type checks, WASM builds and worker tests while building a new provider; accepted                                                          |
| LZ-279 #2: four build runs                                 | Each followed an edit; ended with a portable build                                                                                         |

Tokens were not used as a cost here: most are cached input.

## Landed and remaining

| Landed                    | Covers                                                                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `43249935f` (11-27)       | Resume delivers reason and current failure                                                                                                         |
| `33dcc0e13` (11-28)       | Cargo output ignored                                                                                                                               |
| `15c96764f` (11-29 11:07) | Finish or name the blocker; commit before harness work; audit once; runnable checks in steering; accept justified retreats; policy tests in advice |

`15c96764f` has **no later native attempt**, so its effect is unmeasured.

| Remaining, in order                                  | Kind                               |
| ---------------------------------------------------- | ---------------------------------- |
| Deliver the reason and failed checks on `RETRY`      | Runtime, one function              |
| Report the declared command separately from variants | One worker sentence                |
| Prefer committed or profile toolchain setup          | One Architect sentence             |
| Only errors spend the automatic repair               | Owner decision; changes a contract |
| Scope in a keyed instruction at session start        | Delivery; extends P5               |
| Untracked files in re-captured candidates            | Owner decision, if seen again      |

Attribution: 1 and 3 runtime; 2 task, then advice, with worker reporting; 4 contract and runtime; 5 worker reporting; 6 host and
prompt; LZ-278 driver reload; LZ-271 and LZ-274 transport timeouts unavoidable waiting.

## Limits

Associations only, except where the prompt text itself changed within one session (LZ-271). One task is one task: LZ-277 and LZ-280 are
single cases. Reasoning is mostly encrypted. "Edit" means a completed patch, edit or write call; edits made through a shell are not
counted. Commit detection misses some command forms. Takeover work inside Architect
threads was not re-read. No tests, builds or product code ran; scratch is in `/tmp/audit3`.
