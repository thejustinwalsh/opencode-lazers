# Capacity producer observation — regular Desktop

At Unix milliseconds `1795941838225`, the operator exercised the integrated
`Projects.capacityStatus` RPC for global, project and trunk-root scopes through
the existing regular OpenCode service. The same registered `projects.capacity`
stream returned the root row. No settings or worker state was changed; the
operator closed its own stream afterward.

| Scope              | Configured ceiling | Active | Effective ceiling | Remaining | Queued |
| ------------------ | -----------------: | -----: | ----------------: | --------: | -----: |
| Global             |              unset |      2 |             unset |     unset |      0 |
| LAZERS project     |                  3 |      2 |                 3 |         1 |      0 |
| Current trunk root |   inherited, unset |      2 |                 3 |         1 |      0 |

The RPC and stream agreed. A separate read-only database query found two
`admitted` and 199 `released` admission records for the project. Regular Desktop
Radar showed both LZ-298 and LZ-304 running on `gpt-6-luna`; Architect remained
available. The project ceiling limits new admission; no root or global ceiling
was invented by the read.

LZ-299 is integrated at `2e54c5fea`. Architect recorded whole-plan integration
after reconciling current main `b37ad0fb0`, preserving the accepted capacity
artifact. The original native permission failure was retried through Architect
following the existing user instruction; no SQL workflow repair was used.

This observation covers actual registered producer reads with current workers.
The configurable two-feature-root plus trunk admission walkthrough and the final
Settings UI controls remain release-qualification work. The integration review's
behavior tests cover hierarchical limits and admission races, but they do not
substitute for that walkthrough.

The raw receipt and operator script remain in ignored `.cache/driver/`.
