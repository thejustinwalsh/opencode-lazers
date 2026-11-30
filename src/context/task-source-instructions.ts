import type { ProjectIndex } from "./index.ts"

/** Read context identifies the actual origin; it grants no permission to edit that origin. */
export function taskSourceBlock(source: Awaited<ReturnType<ProjectIndex["taskContext"]>>): string {
  let text = `\n\n## Source context\nWorker workspace ${source.workspace}. Each entry names its actual origin; a canonical-origin reference is read context, not edit authorization. Read current source directly as needed; outlines list declarations, not bodies.\n`
  for (const entry of source.entries) {
    let fence = "```"
    for (const match of entry.text.matchAll(/`+/g))
      if (match[0].length >= fence.length) fence = "`".repeat(match[0].length + 1)
    text += `\n### ${entry.path} (${entry.level})\nOrigin workspace: ${entry.workspace}\n\n${fence}\n${entry.text}\n${fence}\n`
  }
  for (const entry of source.deferred)
    text += `\nAdditional source path (context budget): ${entry.path} (origin workspace: ${entry.workspace}). Read directly as needed.\n`
  for (const entry of source.unavailable)
    text += `\nUnavailable source: ${entry.path} (origin workspace: ${entry.workspace}; ${entry.reason}).\n`
  return text
}
