# Streams

- `client.ts: openStream` owns window movement; its rows are valid only until the next frame. Close streams with their consumer.
- Keep source ordering and cursor tie-breakers identical. Preserve the anchor through refresh, reverse scrolling and filter changes; reject obsolete responses.
- Shared, transfer and RPC-copy transports implement one contract. Use `windowing/` rather than panel-specific pagination.
