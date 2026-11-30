# Host boundaries

- Native parentage records launch history; stored session/input bindings determine control authority. Timestamps order facts, not ownership. Do not stop another controller's work.
- A host call can commit before its acknowledgement fails. Reconcile both outcomes using the recorded IDs and current host facts.
- Idle is not completion: include owned queued inputs, background-job delivery and restart recovery. Persist unfinished intent until the host operation settles.
- For host lifecycle changes, test admission and result delivery through the pinned native implementation; a scripted host cannot establish those semantics.
