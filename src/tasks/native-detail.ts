import { laneLayout } from "../details/lane.ts"
import { attemptLane, taskStats } from "./stats.ts"
import { criterionLine } from "./criterion.ts"
import { taskHeading } from "./presentation.ts"
import { taskProgress } from "./task-progress.ts"
import type { TaskDetail } from "./contract.ts"

/** Shared read projection for the native inspector and offline playground. */
export function nativeDetail(
  detail: Extract<TaskDetail, { status: "found" }>,
  plan: { title: string | null; priority: number | null; ordinal: number | null } | null,
  now: number,
) {
  const attempt = detail.attempts?.at(-1)
  const execution = detail.execution
  const state = execution?.state ?? detail.recordedState ?? "submitted"
  const lane = attemptLane(attempt, now)
  const progress = taskProgress({
    state: detail.recordedState ?? state,
    planState: detail.execution?.handoff?.planState,
    attemptState: attempt?.state,
    reason: detail.execution?.reason,
  })
  return {
    ...detail,
    nativeHeading: taskHeading(detail.task.proposal.objective),
    ...(plan && execution
      ? {
          nativeMeta: [
            plan.priority && plan.priority > 0 ? "Priority " + plan.priority : "",
            plan.title || "Plan " + execution.planID.slice(0, 8),
            plan.ordinal === null ? "" : "step " + (plan.ordinal + 1),
          ]
            .filter(Boolean)
            .join(" · "),
        }
      : {}),
    nativeStats: taskStats({
      createdAt: Date.parse(detail.task.createdAt),
      attempt,
      now,
      working: state === "running" || state === "verifying",
    }),
    ...(lane
      ? {
          nativeLane: {
            originAt: lane.originAt,
            count: lane.ticks.length,
            segments: laneLayout(lane).map((segment) =>
              segment.kind === "idle"
                ? { kind: segment.kind, width: segment.width, label: segment.label }
                : {
                    kind: segment.kind,
                    width: segment.width,
                    marks: segment.marks.map(({ left, failed, count, fromMs, toMs }) => ({
                      left,
                      failed,
                      count,
                      fromMs,
                      toMs,
                    })),
                  },
            ),
          },
        }
      : {}),
    nativeProgress: progress.current,
    nativeProgressTone: progress.tone,
    nativeCriteria: detail.task.proposal.acceptance.map(criterionLine),
  }
}
