import type { SQL, WindowQuery } from "../source.ts"

/**
 * Complete a short start-anchored read with rows from its available earlier edge. Center anchors
 * keep their existing half-window lead; a start anchor only reads a lead when its forward side is
 * short.
 */
export function fillWindowRows(
  query: Pick<WindowQuery, "lead" | "fill">,
  fetched: unknown[][],
  window: number,
  run: (sql: SQL) => unknown[][],
) {
  const startFill = query.fill && fetched.length < window ? query.fill : undefined
  const leadQuery = query.lead ?? startFill
  if (!leadQuery) return { rows: fetched, leadCount: 0, leadAsked: 0, forwardCount: fetched.length }

  const leadAsked = query.lead
    ? Math.max(Math.floor(window / 2), window - fetched.length)
    : window - fetched.length
  const lead = leadAsked > 0 ? run(leadQuery(leadAsked)).reverse() : []
  const taken = fetched.slice(0, window - lead.length)
  return {
    rows: [...lead, ...taken],
    leadCount: lead.length,
    leadAsked,
    forwardCount: taken.length,
  }
}
