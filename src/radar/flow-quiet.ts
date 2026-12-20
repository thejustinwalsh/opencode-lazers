import { FLOW_WINDOW_MS } from "./flow-window.ts"
import type { RadarLive } from "./live-view.ts"
import { scopedWorkload } from "./monitor-model.ts"

type Live = RadarLive

const quiet = (heading: string, line: string) => ({ heading, line, state: "" })

function missingSessions(live: Live) {
  const count = live.activityCoverage?.missingSessions ?? 0
  if (count === 0) return undefined
  return quiet(
    "Session activity is syncing",
    "Recent work may be missing while the stored session view catches up.",
  )
}

function unavailableActivity(live: Live) {
  const coverage = live.activityCoverage
  return coverage?.failedReads || coverage?.unavailableTranscripts
    ? quiet(
        "Session activity unavailable",
        "Recent work may be missing while activity is unavailable.",
      )
    : undefined
}

function unreadSteps(live: Live) {
  const reading = live.sessions.filter(
    (session) => session.availability === "available" && session.phasesLoading,
  ).length
  if (reading === 0) return undefined
  return quiet(
    "Reading model steps",
    `${reading === 1 ? "One session's" : `${reading} sessions'`} model steps are still being read; Flow fills in as they arrive.`,
  )
}

function pendingActivity(live: Live) {
  return (live.activityCoverage?.pendingStreams ?? 0) > 0
    ? quiet(
        "Reading session activity",
        "Stored tool and model-step activity is still loading; Flow fills in as it arrives.",
      )
    : undefined
}

function truncatedActivity(live: Live, now: number) {
  const coverage = live.activityCoverage
  return (coverage?.truncatedStreams ?? 0) > 0 ||
    (coverage?.recentTruncatedAt !== undefined &&
      coverage.recentTruncatedAt >= now - FLOW_WINDOW_MS)
    ? quiet(
        "Activity window is partial",
        "Some recent session activity is outside the displayed range; Flow cannot confirm inactivity.",
      )
    : undefined
}

function activeWork(live: Live) {
  const active = live.sessions.some(
    (session) =>
      session.availability === "available" &&
      (session.state === "busy" || session.assignment !== null),
  )
  return active
    ? quiet(
        "Work is active",
        "No recent model or tool event is recorded; activity may still be arriving.",
      )
    : undefined
}

function incompleteCoverage(live: Live, now: number) {
  const coverage = live.activityCoverage
  return coverage &&
    !coverage.complete &&
    !(coverage.recentTruncatedAt !== undefined && coverage.recentTruncatedAt < now - FLOW_WINDOW_MS)
    ? quiet(
        "Session activity is syncing",
        "Recent work may be missing while the stored session view catches up.",
      )
    : undefined
}

function idleState(live: Live) {
  const architect = live.sessions.find(
    (session) => session.availability === "available" && session.isCurrentArchitect === true,
  )
  const queued = scopedWorkload(live)?.queued ?? 0
  const parts = [
    architect?.state === "idle" ? "Architect is idle" : "",
    queued > 0 ? `${queued} ${queued === 1 ? "task is" : "tasks are"} queued` : "",
  ].filter(Boolean)
  return {
    heading: "Nothing is flowing",
    line: "No session has called a model or a tool in the last two minutes.",
    state: parts.length ? `${parts.join(" · ")}.` : "",
  }
}

/** Empty Flow is definitive only when stored session, transcript and activity windows are complete. */
export function quietSentences(live: Live, now = live.observedAt) {
  const states = [
    missingSessions(live),
    unavailableActivity(live),
    unreadSteps(live),
    pendingActivity(live),
    truncatedActivity(live, now),
    activeWork(live),
    incompleteCoverage(live, now),
  ]
  return states.find((state) => state !== undefined) ?? idleState(live)
}
