# Local inference

- `lifecycle.ts: ExclusiveModels` serializes disposal and allocation; `lease.ts: ModelLease` fences ownership across clients. Never allocate around unfinished disposal.
- Omni text/audio share one ruNNtime model owner; D1 uses ruNNtime too. Release CPU weight buffers after upload and release model resources on their owning lifecycle.
- Retry transient loading, not completed inference. `relay/` owns transport/provider teardown separately from model disposal.
