import { currentAgentID } from "../agents/names.ts"
import type { RunnerStore } from "./store.ts"
import { taskTitle } from "../tasks/presentation.ts"

/** The native session title: the project code, then the text, cut to 120 characters. */
export function sessionTitle(code: string, text: string): string {
  return `${code} · ${text}`.slice(0, 120)
}

const roleIcons = new Map([
  ["architect", "🧭"],
  ["auditor", "🔎"],
  ["implementor", "🛠️"],
  ["verifier", "🧪"],
])

/** Name a newly created session using the same public reference as the Tasks panel. */
export function taskSessionTitle(
  store: RunnerStore,
  role: string,
  planID: string,
  taskIDs?: readonly string[],
) {
  const plan = taskIDs?.length ? undefined : store.plan(planID)
  const input = plan
    ? (JSON.parse(plan.body) as { title?: string; objective: string; nodes: { taskID: string }[] })
    : undefined
  const anchor = taskIDs?.[0] ?? input?.nodes[0]?.taskID
  const count = taskIDs?.length || input?.nodes.length || 0
  const reference = anchor && store.repository.referenceFor(anchor)
  const task = anchor && (taskIDs?.length || count === 1) ? store.repository.get(anchor) : undefined
  const subject =
    task?.proposal.sessionName?.trim().replace(/\s+/g, " ") ||
    taskTitle(task?.proposal.objective || input?.title || input?.objective || role)
  const icon = roleIcons.get(currentAgentID(role)) ?? "🤖"
  return sessionTitle(
    `${icon} ${reference ?? store.repository.projectCode() ?? "LAZERS"}${count > 1 ? ` +${count - 1}` : ""}`,
    subject,
  )
}
