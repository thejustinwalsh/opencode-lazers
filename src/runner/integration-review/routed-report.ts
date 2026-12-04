import { isDeepStrictEqual } from "node:util"
import {
  recordCompletionTransition,
  integrationCompletionActorID,
} from "../completion-transition.ts"
import { gitAsync } from "../artifacts.ts"
import {
  completionCallReply,
  recordCompletionReply,
  type CompletionInvocation,
} from "../completion-replay.ts"
import { completionJevPrompt, type CompletionJevJudge } from "../completion-jev.ts"
import { advanceRoutedCompletion, type RoutedCompletionEvent } from "../routed-completion.ts"
import { errorText } from "../runtime-helpers.ts"
import type { RunnerStore } from "../store.ts"
import type {
  IntegrationReviewCompletion,
  IntegrationReviewRecord,
  IntegrationReviewReportInput,
} from "./contract.ts"
import { mergeReviewReport, reviewReportProblems } from "./report.ts"
import { reviseReview } from "./store.ts"

type Reply = {
  status: string
  next: string
  feedback?: string
  failures?: number
  problems?: string[]
}
type Patch = Exclude<ReturnType<Parameters<typeof reviseReview>[3]>, undefined>

const step = (
  current: IntegrationReviewCompletion,
  type: RoutedCompletionEvent["type"],
): IntegrationReviewCompletion => ({
  ...current,
  ...advanceRoutedCompletion(
    {
      route_state: current.routeState,
      failure_count: current.failureCount,
      failure_limit: current.failureLimit,
    },
    { type },
  ),
})

const terminalReply = (current: IntegrationReviewCompletion, problems: string[]): Reply => ({
  status: current.routeState,
  failures: current.failureCount,
  ...(current.feedback ? { feedback: current.feedback } : {}),
  problems,
  next: "End this turn. The Architect receives the settled audit verdict.",
})

export async function reviewWorkChanged(review: IntegrationReviewRecord) {
  if (!review.workspace || !review.report) return true
  const [head, status] = await Promise.all([
    gitAsync(review.workspace, ["rev-parse", "HEAD"]),
    gitAsync(review.workspace, ["status", "--porcelain"]),
  ])
  return head !== review.report.finalCommit || Boolean(status)
}

/** Advance one authenticated report call. Stage entry and its inputs survive a lost tool process. */
export async function submitRoutedReview(
  store: RunnerStore,
  original: IntegrationReviewRecord,
  input: IntegrationReviewReportInput,
  key: CompletionInvocation,
  judge: CompletionJevJudge | undefined,
  currentInput: () => Promise<string | undefined>,
  notify: (review: IntegrationReviewRecord) => void,
  now: () => number,
  signal?: AbortSignal,
) {
  let review = original
  let machine = original.completion!
  const { inputID, assistantID, callID } = key
  const replay = () => store.read((db) => completionCallReply(db, key))
  const previous = replay()
  if (previous) return previous
  const events: { type: RoutedCompletionEvent["type"]; state: IntegrationReviewCompletion }[] = []
  const advance = (type: RoutedCompletionEvent["type"]) => {
    machine = step(machine, type)
    events.push({ type, state: machine })
  }
  const terminal = () => machine.routeState === "passed" || machine.routeState === "failed"
  if (terminal()) return terminalReply(machine, review.problems)
  if (review.state !== "running") throw new Error("The Auditor round is no longer running")

  // The row version fences every asynchronous read and judgment. The tool reply and
  // the committed verdict share one transaction, including the decision notification.
  const commit = (event: string, patch: Patch, reply?: Reply) =>
    store.atomic((db) => {
      const existing = completionCallReply(db, key)
      if (existing) return existing
      const next = reviseReview(
        store,
        review.id,
        { actor: original.sessionID!, event, now: now() },
        (live) =>
          live.version === review.version &&
          live.sessionID === original.sessionID &&
          live.state === "running"
            ? { ...patch, completion: machine, promptID: inputID, promptSent: true, detail: null }
            : undefined,
      )
      if (!next)
        throw new Error("The integration review changed. Read the current Auditor instruction.")
      for (const { type, state } of events.splice(0))
        recordCompletionTransition(
          store,
          review.planID,
          review.taskIDs,
          integrationCompletionActorID(review.id, review.round),
          type,
          state,
        )
      review = next
      if (patch.state === "reported") notify(next)
      if (reply) return recordCompletionReply(db, key, reply)
    })
  const exactInput = async () => {
    if ((await currentInput()) !== inputID)
      throw new Error("The review call no longer belongs to the active native input")
  }
  const work = "finalCommit" in input ? mergeReviewReport(review.report, input) : undefined
  if (work) delete work.selfEvaluation
  const packet = input.selfEvaluation
  const owesPacket = machine.routeState === "awaiting_packet" || machine.routeState === "judging"
  let changed = false
  if (owesPacket) {
    changed = await reviewWorkChanged(review)
    if (work && review.report) {
      const { selfEvaluation: _priorPacket, ...authored } = review.report
      changed ||= !isDeepStrictEqual(work, authored)
    }
    if (changed) {
      advance("WORK_EDITED")
      machine.packet = undefined
      machine.score = undefined
      machine.feedback = undefined
      if (!work) {
        await exactInput()
        return commit(
          "work-edited",
          {},
          {
            status: "report-incomplete",
            failures: machine.failureCount,
            next: "The reviewed work changed. Submit the updated report for mechanical checks.",
          },
        )
      }
    }
  }
  if (machine.routeState === "awaiting_work" || machine.routeState === "checking") {
    if (!work)
      throw new Error(
        "Submit the reviewed commit, findings, coverage and check results before the self-evaluation packet",
      )
    if (machine.routeState === "awaiting_work") advance("SUBMIT_WORK")
    Object.assign(machine, { inputID, assistantID, callID })
    await exactInput()
    const superseded = commit("checks-started", { report: work, finalCommit: work.finalCommit })
    if (superseded) return superseded
    let checked
    try {
      checked = await reviewReportProblems(review, work)
    } catch (error) {
      await exactInput()
      advance("CHECK_INTERRUPTED")
      return commit(
        "checks-interrupted",
        {},
        {
          status: "report-incomplete",
          failures: machine.failureCount,
          next: `The runtime could not inspect the review worktree. Submit the report again. ${errorText(error)}`,
        },
      )
    }
    await exactInput()
    const { problems, validation } = checked
    advance(validation.length ? "CHECK_FAILED" : "CHECK_PASSED")
    machine.feedback = validation[0]
    const reply = terminal()
      ? terminalReply(machine, problems)
      : validation.length
        ? {
            status: "report-incomplete",
            failures: machine.failureCount,
            problems,
            feedback: validation[0],
            next: "Correct the first mechanical failure and submit the report again.",
          }
        : {
            status: "need-self-eval-packet",
            failures: machine.failureCount,
            problems,
            next: `Submit selfEvaluation with worked, wentWrong, struggled and recommendations through this tool. ${completionJevPrompt("integrationAudit")}`,
          }
    return commit(
      terminal() ? "reported" : "report-feedback",
      { problems, ...(terminal() ? { state: "reported" } : {}) },
      reply,
    )
  }
  if (!packet || !review.report)
    throw new Error("Submit selfEvaluation with worked, wentWrong, struggled and recommendations")
  if (machine.routeState === "awaiting_packet") advance("SUBMIT_PACKET")
  else if (
    machine.inputID === inputID &&
    (machine.assistantID !== assistantID || machine.callID !== callID)
  )
    throw new Error("A judgment is already running for this Auditor input")
  Object.assign(machine, { packet, inputID, assistantID, callID })
  await exactInput()
  const pending = commit("packet-submitted", {})
  if (pending) return pending
  let judged
  try {
    if (!judge) throw new Error("The configured decision service is unavailable")
    judged = await judge({
      role: "integrationAudit",
      packet,
      evidence: review.report,
      previousScore: machine.score,
      signal,
    })
  } catch (error) {
    await exactInput()
    advance("JEV_INTERRUPTED")
    return commit(
      "judgment-interrupted",
      {},
      {
        status: "need-self-eval-packet",
        failures: machine.failureCount,
        next: `Jev could not complete this review. Resubmit the packet. ${errorText(error)}`,
      },
    )
  }
  const edited = await reviewWorkChanged(review)
  await exactInput()
  if (edited) {
    advance("WORK_EDITED")
    delete machine.packet
    delete machine.score
    delete machine.feedback
    return commit(
      "work-edited",
      {},
      {
        status: "report-incomplete",
        failures: machine.failureCount,
        next: "The work changed during judgment. Submit the updated report for mechanical checks.",
      },
    )
  }
  advance(judged.accepted ? "JEV_ACCEPTED" : "JEV_REQUESTED_REVISION")
  machine.score = judged.score
  machine.feedback = judged.feedback
  if (terminal())
    return commit(
      "reported",
      { state: "reported", report: { ...review.report!, selfEvaluation: packet } },
      terminalReply(machine, review.problems),
    )
  return commit(
    "packet-feedback",
    {},
    {
      status: "jev-feedback",
      feedback: judged.feedback,
      failures: machine.failureCount,
      next: "Revise the self-evaluation packet and call this tool again.",
    },
  )
}
