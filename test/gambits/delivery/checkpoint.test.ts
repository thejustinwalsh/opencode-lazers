import { expect, test } from "bun:test"
import { Effect } from "effect"
import { fixture, callContext } from "./fixture.ts"
import { registerRecoveryTools } from "../../../src/recovery/tools.ts"
import type { HostMessageClient } from "../../../src/core/host-messages.ts"
import type { SteerWorkerInput } from "../../../src/runner/host.ts"
import { prepareCheckpointGambits } from "../../../src/gambits/delivery/checkpoint.ts"
import { deliveryPage, setDeliveryPolicy } from "../../../src/gambits/delivery/records.ts"
import { deliveryEvidence } from "../../../src/gambits/delivery/evidence.ts"

test("registered Architect correction enriches the SAME bound steer, retains original diagnosis/check, and never resends unknown delivery", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  const sends: SteerWorkerInput[] = []
  let loseAcknowledgement = false
  let failLookup = false
  await Effect.runPromise(
    Effect.scoped(
      registerRecoveryTools(f.ctx, f.repository, {} as HostMessageClient, {
        steer: async (input) => {
          input.confirm?.()
          sends.push(input)
          if (loseAcknowledgement) throw new Error("acknowledgement lost")
        },
        wake: () => {},
        decisions: {
          select: () => undefined,
          transport: () => ({ systemOne: async () => ({ error: "No decision model selected" }) }),
          generate: async () => {
            throw new Error("unused")
          },
        },
        gambitGuidance: (command) => {
          if (failLookup) throw new Error("index unavailable")
          return prepareCheckpointGambits(f.repository, f.index, command)
        },
      }),
    ),
  )
  const invoke = (name: string, input: unknown) =>
    Effect.runPromise(f.tools.get(name)!.execute(input, callContext("owner", "architect")))
  const concernID = crypto.randomUUID()
  const boundary = { fromSequence: 0, throughSequence: 0 }
  await invoke("lz-record-recovery-concern", {
    requestID: "concern",
    concernID,
    sourceAttemptID: attempt.id,
    ruleID: "explicit-check",
    reason: "Signal owner disposed unexpectedly",
    evidenceBoundary: boundary,
    evidence: [],
  })
  const input = {
    requestID: "checkpoint",
    attemptID: attempt.id,
    concernID,
    evidenceBoundary: boundary,
    intent: "correction",
    guidance:
      "Original diagnostic: Signal owner disposed unexpectedly. Repair it without changing task scope.",
    check: { command: "bun test --timeout 120000 src/main.test.ts", workdir: f.root },
  }
  const delivered = await invoke("lz-checkpoint-recovery-worker", input)
  expect(String(delivered.content)).toContain('"status":"admitted"')
  expect(sends).toHaveLength(1)
  expect(sends[0]).toMatchObject({
    sessionID: attempt.session_id,
    attemptID: attempt.id,
    directory: attempt.workspace,
  })
  expect(sends[0]!.text).toContain(input.guidance)
  expect(sends[0]!.text).toContain(input.check.command)
  expect(sends[0]!.text).toContain("Applicable Gambit")
  const receipt = deliveryPage(f.repository, f.projectKey)[0]!.receipt
  expect(receipt).toMatchObject({
    carrier: "checkpoint",
    checkpointRequestID: input.requestID,
    assignedMessageID: attempt.message_id,
    messageID: sends[0]!.id,
    arm: "rescue",
  })
  expect(deliveryEvidence(f.repository, receipt).exposure).toBe(
    "checkpoint-admitted; model consumption unproven",
  )
  await invoke("lz-checkpoint-recovery-worker", input)
  expect(sends).toHaveLength(1)
  loseAcknowledgement = true
  await invoke("lz-checkpoint-recovery-worker", { ...input, requestID: "unknown" })
  await invoke("lz-checkpoint-recovery-worker", { ...input, requestID: "unknown" })
  expect(sends).toHaveLength(2)
  const unknown = deliveryPage(f.repository, f.projectKey).at(-1)!.receipt
  expect(deliveryEvidence(f.repository, unknown).exposure).toBe("native-prompt-unconfirmed")
  setDeliveryPolicy(f.repository, f.projectKey, { enabled: false, trials: false })
  loseAcknowledgement = false
  await invoke("lz-checkpoint-recovery-worker", { ...input, requestID: "disabled" })
  expect(sends).toHaveLength(3)
  expect(sends[2]!.text).toContain(input.guidance)
  expect(sends[2]!.text).not.toContain("Applicable Gambit")
  failLookup = true
  const fallback = await invoke("lz-checkpoint-recovery-worker", {
    ...input,
    requestID: "lookup-failed",
  })
  expect(String(fallback.content)).toContain('"status":"admitted"')
  expect(sends).toHaveLength(4)
  expect(sends[3]!.text).toContain(input.guidance)
  expect(sends[3]!.text).toContain(input.check.command)
  expect(sends[3]!.text).not.toContain("Applicable Gambit")
})
