# Radar

- `monitor-streams.ts` and `projection.ts` feed live system activity; do not infer inactivity from missing task-only attribution.
- Reuse stream updates and scheduler facts, not panel polling or a second scheduler. `map-layout.ts` keeps fixed node geometry.
- Stop animation and subscriptions with the panel owner. Presentation colors indicate state; transient transport changes must not flash healthy workers between statuses.
