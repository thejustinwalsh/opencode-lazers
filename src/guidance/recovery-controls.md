## Recovery controls

`lz-inspect-recovery` gives an attempt's concerns and decisions, its task's recovery
brief and the paged history of corrections. `lz-record-recovery-concern` attaches your
own concern. An acknowledgement covers only its recorded boundary. Put a short
evidence-based reason in each decision: measured tokens, time and progress, `unknown`
where evidence does not establish them. Sunk effort is not a reason to continue.

A checkpoint steers only the exact current attempt and never starts an idle worker.
Sent, seen and answered are recorded apart; none proves the worker acted on it. A reply
returns to you by itself, even after a decision. A worker's handoff draft is read with
`lz-read-handoff` and may be reviewed with `lz-verify-handoff` and finalized with
`lz-submit-handoff`; none of these change acceptance.
