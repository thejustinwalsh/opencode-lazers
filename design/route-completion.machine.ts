// Proposed routed-turn protocol. The host supplies authenticated, current outcomes
// and commits each transition with its tool reply before delivering that reply.
import { assign, setup } from "xstate"

export const routeCompletionMachine = setup({
  types: {
    context: {} as { failures: number; failureLimit: number },
    input: {} as { failureLimit?: number } | undefined,
    events: {} as
      | { type: "SUBMIT_WORK" }
      | { type: "CHECK_FAILED" }
      | { type: "CHECK_PASSED" }
      | { type: "SUBMIT_PACKET" }
      | { type: "JEV_ACCEPTED" }
      | { type: "JEV_REQUESTED_REVISION" }
      | { type: "WORK_EDITED" },
  },
  actions: {
    countFailure: assign({ failures: ({ context }) => context.failures + 1 }),
  },
  guards: {
    reachesLimit: ({ context }) => context.failures + 1 >= context.failureLimit,
  },
}).createMachine({
  id: "routeCompletion",
  initial: "awaitingWork",
  context: ({ input }) => ({ failures: 0, failureLimit: input?.failureLimit ?? 5 }),
  states: {
    awaitingWork: { on: { SUBMIT_WORK: "checking" } },
    checking: {
      on: {
        CHECK_FAILED: [
          { guard: "reachesLimit", actions: "countFailure", target: "failed" },
          { actions: "countFailure", target: "awaitingWork" },
        ],
        CHECK_PASSED: "awaitingPacket",
        WORK_EDITED: "awaitingWork",
      },
    },
    awaitingPacket: {
      on: { SUBMIT_PACKET: "judging", WORK_EDITED: "awaitingWork" },
    },
    judging: {
      on: {
        JEV_ACCEPTED: "passed",
        JEV_REQUESTED_REVISION: [
          { guard: "reachesLimit", actions: "countFailure", target: "passed" },
          { actions: "countFailure", target: "awaitingPacket" },
        ],
        WORK_EDITED: "awaitingWork",
      },
    },
    passed: { type: "final" },
    failed: { type: "final" },
  },
})
