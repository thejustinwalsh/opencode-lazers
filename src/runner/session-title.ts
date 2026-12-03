import type { RunnerStore } from "./store.ts"
import { taskTitle } from "../tasks/presentation.ts"

/** The native session title: the project code, then the text, cut to 120 characters. */
export function sessionTitle(code: string, text: string): string {
  return `${code} · ${text}`.slice(0, 120)
}

/** Name a newly created session using the same public reference as the Tasks panel. */
export function taskSessionTitle(
  store: RunnerStore,
  role: string,
  planID: string,
  taskIDs?: readonly string[],
) {
  const plan = taskIDs?.length === 1 ? undefined : store.plan(planID)
  const input = plan
    ? (JSON.parse(plan.body) as { title?: string; objective: string; nodes: { taskID: string }[] })
    : undefined
  const anchor = taskIDs?.[0] ?? input?.nodes[0]?.taskID
  const count = taskIDs?.length || input?.nodes.length || 0
  const reference = anchor && store.repository.referenceFor(anchor)
  const task = count === 1 && anchor ? store.repository.get(anchor) : undefined
  const subject =
    count > 1 && input
      ? input.title || input.objective
      : task?.proposal.sessionName || task?.proposal.objective
  const icon = role === "architect" ? "🧭" : role === "auditor" ? "🔎" : "🛠️"
  return sessionTitle(
    `${icon} ${reference ?? store.repository.projectCode() ?? "LAZERS"}${count > 1 ? ` +${count - 1}` : ""}`,
    taskTitle(subject || input?.title || input?.objective || role),
  )
}
