import type { ProjectIndex } from "../context/index.ts"
import { taskSourceBlock } from "../context/task-source-instructions.ts"
import type { getTaskDetail } from "./stream-query.ts"

type TaskDetail = Extract<Awaited<ReturnType<typeof getTaskDetail>>, { status: "found" }>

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
    return { text: taskSourceBlock(source), tokens: source.tokens }
  } catch {
    context.signal.throwIfAborted()
    return { text: "\n\nSource context is unavailable. Read the referenced source directly." }
  }
}
