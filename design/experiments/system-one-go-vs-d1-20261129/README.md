# OpenCode Go versus local D1 — recorded System One replay

All four routes returned answers for the completed replays. Go routes were faster on this sample. This experiment measures latency, repeatability and disagreement; it has no independent correctness labels.

## Inputs and execution

The driver read 23 existing `planning_decisions` records. Their historical outcome was `unavailable` with reason `no-window`; there were no saved D1 answers to treat as a reference result. These records contain coordinator/operator messages, not a representative user benchmark.

Selection took the latest three messages from each original-length group: below 300 characters, 300–899, and at least 900. Only one short message existed, yielding seven messages. `sentenceWindows`, `packToLimit` and `stateLimit` selected the first valid production window per message without manual truncation.

The batched replay used the 13 current `OBSERVATIONS`, `breadthQuestion()` and `sizeQuestion()`: 15 questions covering binary, score and choice schemas. `sizeQuestion()` is retained replay coverage, not a claim that the current planning default invokes it. Each of seven windows ran twice on each route, yielding 56 requests and 840 answers.

A second replay used windows 1, 4 and 7 and one question per request (`names_code`, `breadth`, `size`). Two passes on four routes yielded 72 requests. Model order rotated between cases; calls were sequential. No model assignment changed.

Local requests used `LocalInference.systemOne`, pinned Liquid `d1-omni-600M` revision `02b55d7076f15129e59ab3f94783f32c4b088674`, converted Q8 weights, and ruNNtime pin `625c05e0834753302aef41a122e7121f6c6e3276` in the regular Desktop. The RPC's historical model alias remains `d1-omni-2b`; it does not identify a 2B checkpoint.

The live native catalog listed the three Go decision routes through `model.list({types:['decision']})`. Native HTTP `generate.decisions` returned `ModelNotFound` on those routes, so the driver used the [documented Go System One endpoint](https://opencode.ai/docs/console/go/) with the existing OpenCode credential in memory. This does not prove the in-process production `experimental.generate.decisions` adapter fails. No credentials or complete corpus text appear in these committed artifacts.

## Completed batched replay

| Route                  | Requests successful |   Median |      p95 | Repeat labels equal | Current market cost, all 14 requests |
| ---------------------- | ------------------: | -------: | -------: | ------------------: | -----------------------------------: |
| Local D1 Q8            |               14/14 | 2,005 ms | 4,180 ms |             105/105 |                                    — |
| Go Jev 1.14            |               14/14 |   198 ms |   699 ms |             103/105 |                         $0.000827148 |
| Go Gemini Decision 1   |               14/14 |   374 ms |   668 ms |             105/105 |                           $0.0023234 |
| Go GPT-6 Luna Decision |               14/14 |   332 ms |   526 ms |             105/105 |                           $0.0040684 |

Prices use the live OpenRouter catalog: `typesafe/jev-1.14` at $0.042/M input tokens, `google/gemini-decision-1` and `openai/gpt-6-luna-decisions` at $0.10/M input tokens. Catalog output price is zero. Subscription-reported zero charges are not used. Exact-decimal valuation uses measured tokens; local D1 has no matching market price in this comparison, so its price is omitted.

Binary labels use the existing 0.3/0.7 interpretation, choice uses the chosen key, and score uses the most probable criterion. First-pass agreement with D1 was 37/105 for Jev and 48/105 for each other Go route. **Agreement with D1 is not accuracy.** Native confidence fields also differ from the local adapter's derived maximum-probability confidence; these values are not interchangeable calibration measurements.

## Completed single-question replay

| Route                  | Requests successful | Median |      p95 | Input tokens |
| ---------------------- | ------------------: | -----: | -------: | -----------: |
| Local D1 Q8            |               18/18 | 452 ms | 3,371 ms |        3,132 |
| Go Jev 1.14            |               18/18 | 148 ms |   485 ms |        8,250 |
| Go Gemini Decision 1   |               18/18 | 280 ms |   513 ms |        4,638 |
| Go GPT-6 Luna Decision |               18/18 | 211 ms |   429 ms |        4,848 |

This completed run followed a regular Desktop restart. The earlier interrupted run remains separate: the renderer crashed while its trace reported a 4.73 GB heap. Go calls still worked, but local calls lost the Desktop heartbeat. The driver preserved that partial run and did not include it in completed-run statistics. [Memory investigation](../../reviews/renderer-memory-20261129.md) records the crash, fresh-run measurements and retained CPU embedding.

## Gambits

`design/gambits.md` remains a proposed plan; no Gambit runtime exists. Its current design uses package/path/API matches and SQLite FTS5, without a decision-model call for every lookup. A configured reasoning model researches and revises Gambits. This System One replay therefore cannot measure an implemented Gambit route, and adding one solely for this comparison would change the design.

## Reproduction records and limits

`results.json` contains aggregate measurements and route provenance. Private inputs, exact responses and Unix millisecond timestamps remain under `.cache/driver/system-one-replay-20261129/`; the ignored driver harness reads actual database records and existing OpenCode credentials. The corpus is small, selected by length/recency, and contains operational requests. Two repeats do not establish production reliability, correctness or a quality winner. No routing or threshold change follows from this experiment alone.
