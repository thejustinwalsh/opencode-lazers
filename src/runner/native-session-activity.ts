/** Cache routing uses provider activity; worker liveness uses the native lifecycle clock. */
export function sessionActivity(
  agent: string | undefined,
  modelActivityAt: number | undefined,
  busyAt: number,
  idleAt: number,
): { activityAt?: number } {
  if (agent === "architect")
    return modelActivityAt === undefined ? {} : { activityAt: modelActivityAt }
  const activityAt = Math.max(busyAt, idleAt)
  return activityAt > 0 ? { activityAt } : {}
}
