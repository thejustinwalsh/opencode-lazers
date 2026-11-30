import type { OutboxRow, PlanRow } from "./store.ts"

function taskID(value: unknown) {
  if (typeof value === "string") return [value]
  return []
}

function reviewableTaskID(value: unknown) {
  if (typeof value !== "object" || !value || !("taskID" in value)) return []
  return taskID(value.taskID)
}

/** One payload contract for delivery partitioning and historical stream affinity. */
export function outcomeTaskIDs(row: { payload: string }): string[] {
  try {
    const payload = JSON.parse(row.payload) as {
      taskID?: unknown
      taskIDs?: unknown
      reviewableTasks?: unknown
    }
    return [
      ...new Set([
        ...taskID(payload.taskID),
        ...(Array.isArray(payload.taskIDs) ? payload.taskIDs.flatMap(taskID) : []),
        ...(Array.isArray(payload.reviewableTasks)
          ? payload.reviewableTasks.flatMap(reviewableTaskID)
          : []),
      ]),
    ]
  } catch {
    // Malformed notices cannot establish stream affinity.
    return []
  }
}

function dependencies(
  plan: Pick<PlanRow, "body">,
): Array<{ prerequisite: string; successor: string }> {
  try {
    const body = JSON.parse(plan.body) as {
      dependencies?: Array<{ prerequisite?: unknown; successor?: unknown }>
    }
    return (body.dependencies ?? []).flatMap((edge) =>
      typeof edge?.prerequisite === "string" && typeof edge.successor === "string"
        ? [{ prerequisite: edge.prerequisite, successor: edge.successor }]
        : [],
    )
  } catch {
    // Direct task IDs remain useful when the plan graph cannot be read.
    return []
  }
}

/** Task-scoped outcome fields define the stream; plan-wide notices intentionally do not. */
export function outcomeStream(plan: Pick<PlanRow, "body">, rows: readonly OutboxRow[]) {
  const taskIDs = new Set(rows.flatMap(outcomeTaskIDs))
  if (!taskIDs.size) return undefined
  const carrier = rows.toSorted((left, right) => right.sequence - left.sequence)[0]
  if (!carrier) return undefined
  const dependentTaskIDs = dependencies(plan)
    .filter((edge) => taskIDs.has(edge.successor))
    .map((edge) => edge.prerequisite)
  return { taskIDs: [...taskIDs], dependentTaskIDs, deliveryID: carrier.id }
}

function taskComponents(plan: Pick<PlanRow, "body">, taskIDsByRow: string[][]) {
  const parent = new Map<string, string>()
  const find = (id: string): string => {
    const current = parent.get(id)
    if (!current || current === id) return current ?? id
    const root = find(current)
    parent.set(id, root)
    return root
  }
  const union = (left: string, right: string) => {
    const leftRoot = find(left)
    const rightRoot = find(right)
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot)
  }
  for (const taskIDs of taskIDsByRow)
    for (const taskID of taskIDs.slice(1)) union(taskIDs[0]!, taskID)
  for (const edge of dependencies(plan)) union(edge.prerequisite, edge.successor)
  return find
}

/** Partition task outcomes into dependency-connected streams before Architect routing. */
export function partitionOutcomeRows(plan: Pick<PlanRow, "body">, rows: readonly OutboxRow[]) {
  const taskIDsByRow = rows.map(outcomeTaskIDs)
  const find = taskComponents(plan, taskIDsByRow)
  const groups = new Map<string, OutboxRow[]>()
  for (const [index, row] of rows.entries()) {
    const taskIDs = taskIDsByRow[index]!
    const key = taskIDs.length ? `task:${find(taskIDs[0]!)}` : "plan"
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  return [...groups.values()]
}
