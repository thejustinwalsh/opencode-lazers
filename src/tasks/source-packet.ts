import type { ProjectIndex } from "../context/index.ts"
import type { getTaskDetail } from "./stream-query.ts"

type TaskDetail = Extract<Awaited<ReturnType<typeof getTaskDetail>>, { status: "found" }>
type Source = Awaited<ReturnType<ProjectIndex["taskContext"]>>

function sourceEntry(entry: Source["entries"][number]) {
  let fence = "```"
  for (const match of entry.text.matchAll(/`+/g))
    if (match[0].length >= fence.length) fence = "`".repeat(match[0].length + 1)
  return `\n### ${entry.path} (${entry.level})\n\n${fence}\n${entry.text}\n${fence}\n`
}

export async function taskSourcePacket(
  index: Pick<ProjectIndex, "taskContext"> | undefined,
  detail: TaskDetail,
  context: { sessionID: string; agent: string; signal: AbortSignal },
): Promise<{ text: string; tokens?: number }> {
  if (!index) return { text: "" }
  try {
    const advice = detail.advice?.current
    const source = await index.taskContext(context, detail.task.proposal, [
      ...(advice?.findings ?? []),
      ...(advice?.implementationAdvice ?? []),
      ...(advice?.references.map((ref) => ref.reference) ?? []),
    ])
    let text = `\n\n## Source context\nWorkspace ${source.workspace}. Read now from the checkout; outlines list declarations, so read the file for bodies.\n`
    text += source.entries.map(sourceEntry).join("")
    if (source.deferred.length)
      text += `\nAdditional source paths: ${source.deferred.join(", ")}. Read directly as needed.\n`
    return { text, tokens: source.tokens }
  } catch {
    context.signal.throwIfAborted()
    return { text: "\n\nSource context is unavailable. Read the referenced source directly." }
  }
}
