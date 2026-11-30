# Timeline

- `tracks.ts` and `marks.ts` render recorded events; `axis.ts` compresses idle spans without changing timestamps.
- Use equal-height start/line/end tracks and failure colors. Selection opens the underlying event details.
- `streams.ts` and `viewport.ts` own data windows; keep historical tasks reachable and preserve scroll anchors across updates.
