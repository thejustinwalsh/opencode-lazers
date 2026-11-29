import type { SystemPart } from "@opencode/ai/effect"
import { z } from "zod"

const Sources = z.object({
  experimental: z.object({
    instructions: z.array(z.object({ key: z.string(), text: z.string() })),
  }),
})
const projectionKey = "lazers.project-agent-supplement"

/**
 * Native instruction provenance describes the epoch baseline, not the latest keyed entry.
 * Project only our source out of that baseline; preserve other text, cache hints and metadata.
 * Chronological native updates are history and are deliberately not edited.
 */
export function projectCurrentSupplement(
  system: SystemPart[],
  sourceKey: string,
  current: string | null,
) {
  const next = system.flatMap((part): SystemPart[] => {
    if (part.metadata?.[projectionKey] === sourceKey) return []
    const parsed = Sources.safeParse(part.metadata)
    if (!parsed.success) return [part]
    const sources = parsed.data.experimental.instructions
    if (!sources.some((source) => source.key === sourceKey)) return [part]
    const original = sources.map((source) => source.text).join("\n\n")
    const retained = sources
      .filter((source) => source.key !== sourceKey)
      .map((source) => source.text)
      .join("\n\n")
    // Accept our own replay; never guess an owned span in text changed by another hook.
    if (part.text === retained) return retained ? [part] : []
    if (part.text !== original)
      throw new Error("Project supplement baseline no longer matches its native source provenance")
    return retained ? [{ ...part, text: retained }] : []
  })
  if (current !== null)
    next.push({
      type: "text",
      text: current,
      metadata: { [projectionKey]: sourceKey },
    })
  system.splice(0, system.length, ...next)
}
