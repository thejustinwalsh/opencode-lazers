# Integrated Changes consumer observations

Regular OpenCode Desktop 2.4.1, `oc://renderer/index.html`, 2026-11-29.
Integrated source: `d5138a19f`. The operator built the canonical server and GUI,
then called `client.location.reload()` at Unix milliseconds `1795939978969`.
It completed in 2,878 ms. The same active upgrade worker and capacity Auditor
session IDs remained active before and after. No window reload or extra Desktop
profile was used.

## Observed in Desktop

| Action                                                                                      | Result                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Open Changes on LZ-285, Attempt / Newest retained attempt                                   | 31 files render from the real retained comparison.                                                                                                                                   |
| Inspect `src/runner/integration/record.ts`                                                  | Semantic controls name the actual `IntegrationInput` type, lines 14–25, and `reviewedBranchHead` function, lines 32–45. Added code remains readable.                                 |
| Click the `IntegrationInput` semantic control                                               | The control accepts navigation. The comparison remains readable; no exception or source substitution was observed.                                                                   |
| Click the head gutter, then drag lines 4–6                                                  | The inspector reports `record.ts · lines 4–6 · after` and displays the exact three selected lines.                                                                                   |
| Enter a probe draft in the initially empty Architect composer, then click **Ask Architect** | The draft text stays unchanged. A review reference and a quote attachment append, naming LZ-285, the exact path and lines 4–6. The Send button remains available; no prompt is sent. |
| Remove the two probe attachments and the probe text                                         | The composer returns to empty with Send disabled. No durable discussion thread was created.                                                                                          |
| Return to Radar                                                                             | The live LZ-304 upgrade worker appears. Existing native work continues.                                                                                                              |

The code range was selected through real mouse input, not by invoking the
component's selection callback. The draft action used the registered Desktop
consumer and native composer. This covers the same-server, current-Architect,
existing-draft path; it does not substitute for the worker-session, other-server
or shell-composer cases in the audit's probe list.

## Actual registered stream lease

The operator also used the integrated `PagedStreamReader` over the regular
service's actual `lazers.streams` RPC. Its fixture was a two-row window over
existing task rows; no task or discussion records were added or changed.

- First page opened at `1795940431399`.
- After 65 seconds without renewal, the next slide returned the actual typed
  `unknown_stream` error at `1795940496418`.
- The reader reopened at its retained anchor, advanced, and returned the next
  two rows: four distinct task IDs across the two pages.
- `close()` completed, and the native `touch` reply reported `alive: false`.
- Total observed duration: 65,034 ms. The owned stream was removed.

The private receipt is `.cache/driver/030-paged-native-result.json`. This proves
the registered transport/error/lease path used by the reader. It is not a claim
that the Desktop discussion **More** button was tested with populated threads.

## Remaining qualification

Use the audit's remaining cases for landed target/PR ranges, durable threads,
correction navigation, other source languages/layouts/themes and alternate
composer routes. The live database currently has no modern
`code_review_integrations` rows for this project; legacy task integration events
are not fabricated into proven landed ranges. Use actual managed integrations or
owned verification fixtures for those cases.

Architect folded the clarified Since rule into LZ-298: the baseline remains
reviewed, while a current/newer landed head need not be marked reviewed first.
The completed LZ-290 attempt was not restarted. Required identity and target
progression checks remain in scope.
