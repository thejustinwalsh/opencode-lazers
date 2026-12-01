# Local inference

- `lifecycle.ts: ExclusiveModels` serializes disposal and allocation; `lease.ts: ModelLease` fences ownership across clients. Never allocate around unfinished disposal.
- Dictation and Read Aloud share one ruNNtime Omni model owner. System One uses the configured OpenCode route through `planning/decision/configured.ts`. Release CPU weight buffers after upload and release model resources on their owning lifecycle.
- Retry transient loading, not completed inference. `relay/` owns transport/provider teardown separately from model disposal.
