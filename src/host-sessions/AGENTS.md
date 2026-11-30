# Host session projection

- `native.ts` reads the host; `fold.ts` and `state.ts` persist session facts by project/session.
- Native archived status is not execution status. Preserve active workers and current owner bindings when archiving coordinator history.
- `lifetime/` owns collection and queue recovery. Resume cursor work after reconnect; missing observations are not proof a session stopped.
