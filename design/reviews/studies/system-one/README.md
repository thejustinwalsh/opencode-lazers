# Native OpenCode Go versus local D1: typed-question study

This is a bounded comparison, not a production routing recommendation. It uses a frozen public
synthetic corpus and the current native decision API; it does not read or send recorded planning
asks. The earlier operational-ask replay at
[`design/experiments/system-one-go-vs-d1-20261129/`](../../../experiments/system-one-go-vs-d1-20261129/)
is a separate study and its private inputs and measurements are not part of these results.

## Protocol and source reconciliation

- The corpus is `public-synthetic-system-one`, revision 1: 15 cases (6 binary, 5 choice, 4 score),
  each with a frozen typed question and separately authored `expected`, `useful`, and rationale
  labels. Its SHA-256 is
  `b3395a4e6c327ad035b5030cd8571d4ef2c0131fa0e713e72c236224bef180a4`.
  See [`src/studies/system-one/corpus.ts`](../../../../src/studies/system-one/corpus.ts).
- Local D1 receives the same case state and `SystemOneQuestion` through
  `LocalInference.systemOne`. The RPC contract uses the `d1-omni-2b` alias; this study does not
  identify the deployed checkpoint revision.
- Go routes come only from `model.list({ types: ["decision"] })`, filtered to enabled
  `opencode-go` models. Every listed variant is a separate route. Each receives the same case
  state and a `generate.decisions` typed question. Calls go through the native
  `client.experimental.generate.decisions`; there is no endpoint fallback or alternate-model
  substitution.
- The host contract was checked against the pinned OpenCode 2.4.2 definitions in
  [`node_modules/@opencode/protocol/dist/groups/model.d.ts`](../../../../node_modules/@opencode/protocol/dist/groups/model.d.ts)
  and [`node_modules/@opencode/protocol/dist/groups/generate.d.ts`](../../../../node_modules/@opencode/protocol/dist/groups/generate.d.ts),
  indexed by [`.agents/docs/opencode-api.md`](../../../../.agents/docs/opencode-api.md). The
  native decision contract includes model variants, typed answers, input/output token counts,
  and no cached-input token count.
- Binary labels use the established 0.3/0.7 thresholds (`yes`, `no`, otherwise `uncertain`).
  Choice labels use the selected option; score labels use the most-probable ordinal criterion.
  Correctness is exact agreement with `expected`; usefulness is membership in the independently
  authored `useful` set. Neither metric is the same as agreement with local D1.
- Calls are sequential. Route order rotates over cases and repetitions. Latency includes only
  issued inference requests; a route refused after a native failure is marked unavailable for
  the rest of that command, with no-request latency recorded as null.
- Native catalog prices are current OpenCode per-million-token rates. The reported uncached
  subtotal applies the uncached rate to measured input tokens and the catalog output rate to
  measured output tokens. It is an estimate, not a bill; cache token counts are unavailable, so
  exact market cost remains unknown. Local D1 has no native catalog quote.

## Native evidence and run history

Reproduce with:

```sh
bun scripts/planning-report.ts --system-one-study --repetitions 2 --json
```

The first execution, started `2026-11-29T22:45:38.143Z`, saw these enabled Go decision routes in
the native catalog:

| Exact route                       | First native result                                                       |
| --------------------------------- | ------------------------------------------------------------------------- |
| `opencode-go/gemini-decision-1`   | `ModelNotFoundError` — `Model not found: opencode-go/gemini-decision-1`   |
| `opencode-go/gpt-6-luna-decision` | `ModelNotFoundError` — `Model not found: opencode-go/gpt-6-luna-decision` |
| `opencode-go/jev-1.14`            | `ModelNotFoundError` — `Model not found: opencode-go/jev-1.14`            |

Each route's refusal made it unsupported for its remaining scheduled attempts in that process;
the command did not issue replacement requests or synthesize answers. Local D1 answered all 30
scheduled cases (18 correct and useful); no Go result was substituted.

A separate execution, started `2026-11-29T22:47:38.378Z`, used the same corpus and route
selection. All 30 requests succeeded for each of Gemini Decision 1, GPT-6 Luna Decision, Jev
1.14, and local D1. This run is preserved in [`results.json`](./results.json). The change between
the executions only clarified latency accounting for attempts that did not issue a request; the
native request and corpus were unchanged. The initial native refusal and later success are both
reported as observed; neither is discarded as a retry.

## Successful-run measurements

Each route had 30 scheduled and issued calls. Results are aggregate across 15 cases repeated
twice.

| Route                           | Correct / useful | Agreement with D1 | Repeat labels | p50 / p95 latency | Input / output tokens | Uncached catalog estimate |
| ------------------------------- | ---------------: | ----------------: | ------------: | ----------------: | --------------------: | ------------------------: |
| Local D1 (`d1-omni-2b`)         |    18/30 (60.0%) |                 — |         15/15 |      399 / 579 ms |             2,368 / 0 |                not priced |
| OpenCode Go Gemini Decision 1   |     30/30 (100%) |     18/30 (60.0%) |         15/15 |      229 / 329 ms |             4,558 / 0 |                $0.0004558 |
| OpenCode Go GPT-6 Luna Decision |    28/30 (93.3%) |     20/30 (66.7%) |         15/15 |      215 / 303 ms |             5,510 / 0 |                $0.0005510 |
| OpenCode Go Jev 1.14            |    28/30 (93.3%) |     20/30 (66.7%) |         15/15 |      145 / 230 ms |          10,572 / 838 |              $0.000444024 |

The full label and probability distributions, per-attempt failures, measured token coverage, and
native catalog price records are in `results.json`. Local D1's RPC contract reports zero output
tokens. No route reported cache-token counts, so exact costs are unknown even when an uncached
estimate covers every call.

## Limits

The 15 hand-labeled synthetic cases are small, deliberately public, and not sampled from
production requests. Two stable repeats establish only repeatability on these cases. The first
native call in the earlier execution was refused despite catalog support; the subsequent
execution succeeded, so route availability was intermittent during the study. Catalog model
identity does not establish a provider-side checkpoint version. These measurements do not
establish production correctness, quality, reliability, or cost, and do not justify a routing or
threshold change.
