# Stored projections

- `owner.ts: ProjectionOwner` drains incremental work; `lifecycle.ts` persists generation and page watermark together.
- Raise the projection generation when derived content changes. Resume backfills from the stored cursor; do not rebuild full history on each event.
- Projections describe source facts. They do not become a second workflow authority.
