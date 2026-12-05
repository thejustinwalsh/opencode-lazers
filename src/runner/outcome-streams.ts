function taskID(value: unknown) {
  if (typeof value === "string") return [value]
  return []
}

function reviewableTaskID(value: unknown) {
  if (typeof value !== "object" || !value || !("taskID" in value)) return []
  return taskID(value.taskID)
}

/** Extract task identities from a notice for bounded handoff and cache checks. */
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
    // A malformed notice identifies no tasks.
    return []
  }
}
