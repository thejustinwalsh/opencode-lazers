import { describe, expect, spyOn, test } from "bun:test"
import { NativeInteractionBroker } from "../../src/verification/opencode/native-interaction-server.ts"
import {
  NativeInteraction,
  type NativeBinding,
  type NativeOperation,
} from "../../src/verification/opencode/native-interaction-contract.ts"
import { main as verificationCLI } from "../../src/verification/opencode/cli.ts"
import type { NativeInteractionCliDependencies } from "../../src/verification/opencode/native-interaction-cli.ts"
import type { OwnedLaunchManifest } from "../../src/verification/opencode/owned-launch.ts"

const root = "/private/tmp/lazers-native-interaction-cli-pipeline"
const candidatePath = "/workspace/candidate"
const port = 52123
const registration = {
  id: "owned-service",
  version: "2.2.5",
  url: `http://127.0.0.1:${port}`,
  pid: 24_001,
  password: "test-only-password",
}
const manifest: OwnedLaunchManifest = {
  schemaVersion: 1,
  ownerID: "owner-12",
  status: "ready",
  createdAt: "2026-11-01T12:00:00.000Z",
  root,
  baseDirectory: "/private/tmp",
  candidate: {
    workspace: candidatePath,
    revision: "a".repeat(40),
    dirtyPaths: ["src/index.ts"],
    pluginEntry: `${candidatePath}/src/index.ts`,
    guiEntry: `${candidatePath}/desktop/rune/plugin.toml`,
    guiEntryBytes: 1234,
    guiEntryModifiedAt: "2026-11-01T12:00:00.000Z",
    architectDescription: "Defines scoped tasks and acceptance evidence",
  },
  target: {
    desktopBundle: "/Applications/OpenCode.app",
    bundleID: "ai.opencode.desktop",
    version: "2.2.5",
    cliPath: "/Applications/OpenCode.app/Contents/Resources/opencode-cli",
    cliVersion: "2.2.5",
    workspace: candidatePath,
    effectiveStateHome: `${root}/state`,
    serviceRegistrationPath: `${root}/state/opencode/service.json`,
  },
  protocolHandlerBaseline: null,
  service: {
    process: {
      pid: registration.pid,
      startedAt: "Sun Nov  1 12:00:00 2026",
      command: `/owned/opencode-cli serve --service --port ${port}`,
    },
    id: registration.id,
    version: registration.version,
    url: registration.url,
  },
  desktop: {
    pid: 24_002,
    startedAt: "Sun Nov  1 12:01:00 2026",
    command: "/Applications/OpenCode.app/Contents/MacOS/OpenCode",
  },
  observations: [],
}
const binding: NativeBinding = {
  ownerID: manifest.ownerID,
  createdAt: manifest.createdAt,
  root: manifest.root,
  verificationBase: manifest.baseDirectory!,
  candidate: manifest.candidate,
  target: manifest.target,
  service: manifest.service!,
  desktop: manifest.desktop!,
}
const proof = {
  manifest,
  registration,
  health: { pid: registration.pid, version: registration.version },
} as unknown as Awaited<ReturnType<NativeInteractionCliDependencies["verifyOwnedLaunch"]>>

type PipelineOptions = {
  legacyAdapter?: boolean
  legacyStatus?: boolean
  loseEnqueueReply?: boolean
  mismatchAdmissionRefusal?: boolean
}
function pipeline(options: PipelineOptions = {}) {
  let brokerTime = Date.now()
  const broker = new NativeInteractionBroker(
    {
      root,
      verificationBase: manifest.baseDirectory!,
      servicePID: registration.pid,
      version: registration.version,
    },
    () => brokerTime,
  )

  const windowReference = {
    windowID: 12,
    webContentsID: 42,
    rendererPID: 30001,
    generation: 1,
    visible: true,
    focused: true,
  }
  const adapterID = "fixture"
  broker.attach({
    binding,
    adapterID,
    windows: [windowReference],
    capabilities: { modifiedKeys: !options.legacyAdapter },
  })
  const requestIDs: string[] = []
  const acceptedOperations: NativeOperation[] = []
  let enqueueCount = 0
  let loseEnqueueReply = options.loseEnqueueReply === true
  let leaseState: "idle" | "pending" | "ambiguous" | undefined
  let leaseRequestID: string | undefined
  let leaseFinishes = 0
  let leaseMessage: string | undefined
  const rpc = {
    status: async ({ binding: requestedBinding }: { binding: NativeBinding }) => {
      const status = broker.status(requestedBinding)
      if (!options.legacyStatus) return status
      const { capabilities: _capabilities, ...legacyStatus } = status
      return legacyStatus
    },
    enqueue: async (input: Parameters<NativeInteractionBroker["enqueue"]>[0]) => {
      const validation = await NativeInteraction.methods.enqueue.input["~standard"].validate(input)
      if ("issues" in validation) throw new Error("Native RPC enqueue validation failed")
      enqueueCount++
      requestIDs.push(input.requestID)
      acceptedOperations.push(validation.value.operation)
      let result = broker.enqueue(validation.value)
      // A protocol peer completes admitted operations. No Desktop window or input is involved.
      if (result.state === "queued" && broker.status(binding).adapterID === adapterID) {
        const command = broker.poll({
          binding,
          adapterID,
          windows: [windowReference],
          capabilities: { modifiedKeys: !options.legacyAdapter },
        })
        expect(command?.requestID).toBe(input.requestID)
        broker.complete({
          binding,
          adapterID,
          requestID: input.requestID,
          result: { delivery: "delivered" },
        })
      }
      if (options.mismatchAdmissionRefusal && result.state === "refused") {
        result = {
          ...result,
          refusal: { ...result.refusal, requestID: "different-request" },
        }
      }
      if (loseEnqueueReply) {
        loseEnqueueReply = false
        throw new Error("fixture lost the enqueue reply")
      }
      return result
    },
    result: async ({
      binding: requestedBinding,
      requestID,
    }: {
      binding: NativeBinding
      requestID: string
    }) => broker.result(requestedBinding, requestID),
  }
  const client = {
    server: { info: async () => ({ pid: registration.pid, version: registration.version }) },
    rpc: () => rpc,
  } as unknown as ReturnType<NativeInteractionCliDependencies["makeClient"]>
  const dependencies: NativeInteractionCliDependencies = {
    verifyOwnedLaunch: async () => proof,
    beginNativeInteraction: async (_root, requestID) => {
      if (leaseState === "pending" || leaseState === "ambiguous")
        throw new Error(
          "A previous native interaction is unresolved; inspect its request without replay",
        )
      leaseRequestID = requestID
      leaseState = "pending"
      manifest.nativeInteraction = { state: "pending", requestID, kind: "key" }
      return {
        manifest,
        finish: async ({ state, message }) => {
          leaseFinishes++
          if (leaseRequestID !== requestID || leaseState !== "pending")
            throw new Error("Native interaction lease changed while a request was pending")
          leaseState = state
          leaseMessage = message
          manifest.nativeInteraction = {
            state,
            requestID,
            kind: "key",
            ...(message === undefined ? {} : { message }),
          }
          if (state === "ambiguous") manifest.status = "cleanup-blocked"
        },
      }
    },
    makeClient: () => client,
    verifyOwnedSidecar: async () => proof as never,
    resolveNativeInteraction: async (_root, requestID, _delivery, message) => {
      if (leaseRequestID !== requestID || (leaseState !== "pending" && leaseState !== "ambiguous"))
        throw new Error("Native interaction resolution does not match the pending request")
      leaseState = "idle"
      manifest.status = "ready"
      leaseMessage = message
      manifest.nativeInteraction = {
        state: "idle",
        requestID,
        kind: "key",
        ...(message === undefined ? {} : { message }),
      }
      return { ...manifest, nativeInteraction: { state: "idle", requestID } }
    },
  }

  return {
    broker,
    dependencies,
    windowReference,
    requestIDs,
    acceptedOperations,
    enqueueCount: () => enqueueCount,
    leaseState: () => leaseState,
    leaseMessage: () => leaseMessage,
    leaseFinishes: () => leaseFinishes,
    advanceBrokerClock: (milliseconds: number) => (brokerTime += milliseconds),
    seedPendingRequest: (requestID: string, operation: NativeOperation) => {
      leaseRequestID = requestID
      leaseState = "pending"
      manifest.nativeInteraction = { state: "pending", requestID, kind: "key" }
      return broker.enqueue({ binding, requestID, operation })
    },
    seedBrokerRequest: (requestID: string, operation: NativeOperation) =>
      broker.enqueue({ binding, requestID, operation }),
    close: () => broker.detach(binding, broker.status(binding).adapterID!),
  }
}

function nativeArgs(key: string, snapshotID: string): string[] {
  return [
    "native",
    "--root",
    root,
    "--kind",
    "key",
    "--window",
    "12",
    "--snapshot",
    snapshotID,
    "--key",
    key,
  ]
}

function seedActiveRequest(value: Awaited<ReturnType<typeof pipeline>>, requestID: string): void {
  expect(
    value.seedBrokerRequest(requestID, {
      kind: "snapshot",
      window: value.windowReference,
    }),
  ).toEqual({ state: "queued" })
}

function settleActiveRequest(value: Awaited<ReturnType<typeof pipeline>>, requestID: string): void {
  const status = value.broker.status(binding)
  if (status.adapterID === undefined) throw new Error("Fixture adapter disappeared")
  expect(
    value.broker.poll({
      binding,
      adapterID: status.adapterID,
      windows: [value.windowReference],
    }),
  ).toMatchObject({ requestID })
  value.broker.complete({
    binding,
    adapterID: status.adapterID,
    requestID,
    result: { delivery: "delivered" },
  })
}

async function runCLI(
  args: string[],
  dependencies: NativeInteractionCliDependencies,
): Promise<string[]> {
  const lines: string[] = []
  const output = spyOn(console, "log").mockImplementation((...values) => {
    lines.push(values.map(String).join(" "))
  })
  try {
    await verificationCLI(args, dependencies)
    return lines
  } finally {
    output.mockRestore()
  }
}

describe("owned verification CLI and RPC broker", () => {
  test("audio fixtures accept only fixed clip IDs and expose no caller-supplied path option", async () => {
    await expect(
      verificationCLI([
        "audio-fixture",
        "--root",
        root,
        "--window",
        "12",
        "--session",
        "owned-session",
        "--clip",
        "/etc/passwd",
      ]),
    ).rejects.toThrow("--clip must be quick-brown-fox or turn-left-next-street")
    await expect(
      verificationCLI([
        "audio-fixture",
        "--root",
        root,
        "--window",
        "12",
        "--session",
        "owned-session",
        "--clip",
        "quick-brown-fox",
        "--path",
        "/etc/passwd",
      ]),
    ).rejects.toThrow()
  })

  test("parses and admits Ctrl+T through the RPC schema and records the operation", async () => {
    const value = pipeline()
    try {
      expect(value.broker.status(binding)).toMatchObject({
        ready: true,
        capabilities: { modifiedKeys: true },
      })
      const snapshotID = "snapshot"
      await runCLI(nativeArgs("Ctrl+T", snapshotID), value.dependencies)

      expect(value.acceptedOperations).toHaveLength(1)
      expect(value.acceptedOperations[0]).toMatchObject({ kind: "key", key: "Ctrl+T" })

      expect(value.enqueueCount()).toBe(1)
      expect(value.leaseState()).toBe("idle")
    } finally {
      value.close()
    }
  })

  test("keeps existing bare-key requests unchanged", async () => {
    const value = pipeline()
    try {
      const snapshotID = "snapshot"
      await runCLI(nativeArgs("Enter", snapshotID), value.dependencies)
      expect(value.acceptedOperations).toMatchObject([{ kind: "key", key: "Enter" }])
    } finally {
      value.close()
    }
  })

  test("rejects invalid modifier syntax before RPC admission or native input", async () => {
    const value = pipeline()
    try {
      const snapshotID = "snapshot"
      await expect(
        runCLI(nativeArgs("Ctrl+Shift+T", snapshotID), value.dependencies),
      ).rejects.toThrow("Native key must be one of")
      expect(value.enqueueCount()).toBe(0)

      expect(value.leaseState()).toBe("idle")

      const invalidRPCInput = await NativeInteraction.methods.enqueue.input["~standard"].validate({
        binding,
        requestID: "8fc30312-7715-4a1a-a12f-2bb8e53f17c2",
        operation: {
          kind: "key",
          window: value.windowReference,
          snapshotID,
          key: "Ctrl+Shift+T",
        },
      })
      expect("issues" in invalidRPCInput).toBe(true)
    } finally {
      value.close()
    }
  })

  test("refuses modified input for legacy or capability-unknown live adapters", async () => {
    for (const options of [{ legacyAdapter: true }, { legacyStatus: true }]) {
      const value = pipeline(options)
      try {
        const snapshotID = "snapshot"
        await expect(runCLI(nativeArgs("Ctrl+T", snapshotID), value.dependencies)).rejects.toThrow(
          "does not support modified key shortcuts",
        )
        expect(value.enqueueCount()).toBe(0)

        expect(value.leaseState()).toBe("idle")
      } finally {
        value.close()
      }
    }
  })

  test("finishes its matching lease idle after a request-bound admission refusal", async () => {
    const value = pipeline()
    try {
      const snapshotID = "snapshot"
      const activeRequestID = "8fc30312-7715-4a1a-a12f-2bb8e53f17c2"
      const refusalMessage = "A native interaction is already pending; inspect it without replay"
      seedActiveRequest(value, activeRequestID)
      await expect(runCLI(nativeArgs("Enter", snapshotID), value.dependencies)).rejects.toThrow(
        refusalMessage,
      )

      expect(value.enqueueCount()).toBe(1)
      expect(value.leaseState()).toBe("idle")
      expect(value.leaseFinishes()).toBe(1)
      expect(value.leaseMessage()).toBe(refusalMessage)
      expect(manifest.nativeInteraction).toMatchObject({
        state: "idle",
        requestID: value.requestIDs[0],
        message: refusalMessage,
      })
      expect(value.broker.result(binding, value.requestIDs[0]!)).toMatchObject({
        state: "completed",
        result: { delivery: "not-delivered", message: refusalMessage },
        refusal: {
          requestID: value.requestIDs[0],
          operation: value.acceptedOperations[0],
          delivery: "not-delivered",
          message: refusalMessage,
        },
      })
      expect(value.broker.status(binding).blocked).toBe(false)
      expect(value.broker.result(binding, activeRequestID)).toEqual({ state: "queued" })
      settleActiveRequest(value, activeRequestID)
      await runCLI(nativeArgs("Enter", "snapshot"), value.dependencies)
      expect(value.enqueueCount()).toBe(2)

      expect(value.leaseState()).toBe("idle")
      expect(value.leaseFinishes()).toBe(2)
    } finally {
      value.close()
    }
  })

  test("keeps a malformed refusal response ambiguous rather than releasing the lease", async () => {
    const value = pipeline({
      mismatchAdmissionRefusal: true,
    })
    try {
      seedActiveRequest(value, "8fc30312-7715-4a1a-a12f-2bb8e53f17c2")
      await expect(runCLI(nativeArgs("Enter", "snapshot"), value.dependencies)).rejects.toThrow(
        "Native delivery is ambiguous; do not replay",
      )

      expect(value.enqueueCount()).toBe(1)
      expect(value.leaseState()).toBe("ambiguous")
      expect(value.leaseFinishes()).toBe(1)
      expect(value.broker.result(binding, value.requestIDs[0]!)).toMatchObject({
        refusal: {
          requestID: value.requestIDs[0],
          delivery: "not-delivered",
        },
      })
    } finally {
      value.close()
    }
  })

  test("keeps a lost enqueue reply ambiguous while the accepted shortcut runs once", async () => {
    const value = pipeline({ loseEnqueueReply: true })
    try {
      const snapshotID = "snapshot"
      await expect(runCLI(nativeArgs("Ctrl+T", snapshotID), value.dependencies)).rejects.toThrow(
        "Native delivery is ambiguous; do not replay",
      )
      expect(value.leaseState()).toBe("ambiguous")
      expect(value.enqueueCount()).toBe(1)

      const requestID = value.requestIDs[0]!
      let result = value.broker.result(binding, requestID)
      for (let attempt = 0; attempt < 30 && result.state !== "completed"; attempt++) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
        result = value.broker.result(binding, requestID)
      }
      expect(result).toMatchObject({
        state: "completed",
        result: { delivery: "delivered" },
      })

      expect(value.enqueueCount()).toBe(1)
      await expect(
        runCLI(nativeArgs("Enter", "snapshot-before-resolution"), value.dependencies),
      ).rejects.toThrow("previous native interaction is unresolved")
      expect(value.enqueueCount()).toBe(1)

      await runCLI(["native-resolve", "--root", root, "--request", requestID], value.dependencies)
      expect(value.leaseState()).toBe("idle")
      const nextSnapshotID = "snapshot"
      await runCLI(nativeArgs("Enter", nextSnapshotID), value.dependencies)
      expect(value.enqueueCount()).toBe(2)
      expect(value.acceptedOperations).toHaveLength(2)

      expect(value.leaseState()).toBe("idle")
    } finally {
      value.close()
    }
  })

  test("recovers a lost negative admission receipt read-only without re-enqueueing", async () => {
    const value = pipeline({ loseEnqueueReply: true })
    try {
      const activeRequestID = "8fc30312-7715-4a1a-a12f-2bb8e53f17c2"
      const refusalMessage = "A native interaction is already pending; inspect it without replay"
      seedActiveRequest(value, activeRequestID)
      await expect(runCLI(nativeArgs("Enter", "snapshot"), value.dependencies)).rejects.toThrow(
        "Native delivery is ambiguous; do not replay",
      )

      const requestID = value.requestIDs[0]!
      expect(value.leaseState()).toBe("ambiguous")
      expect(value.leaseFinishes()).toBe(1)

      expect(value.enqueueCount()).toBe(1)
      expect(value.broker.result(binding, requestID)).toMatchObject({
        state: "completed",
        result: { delivery: "not-delivered", message: refusalMessage },
        refusal: {
          requestID,
          operation: value.acceptedOperations[0],
          delivery: "not-delivered",
          message: refusalMessage,
        },
      })

      const resolutionOutput = await runCLI(
        ["native-resolve", "--root", root, "--request", requestID],
        value.dependencies,
      )
      expect(JSON.parse(resolutionOutput.at(-1)!)).toMatchObject({
        requestID,
        state: "completed",
        delivery: "not-delivered",
        resolved: true,
        replayed: false,
        message: refusalMessage,
        admissionRefusal: {
          requestID,
          operation: value.acceptedOperations[0],
          delivery: "not-delivered",
          message: refusalMessage,
        },
      })
      expect(value.enqueueCount()).toBe(1)
      expect(value.leaseState()).toBe("idle")
      expect(value.leaseFinishes()).toBe(1)
      expect(value.leaseMessage()).toBe(refusalMessage)
      expect(manifest.nativeInteraction).toMatchObject({
        state: "idle",
        requestID,
        message: refusalMessage,
      })

      expect(value.broker.result(binding, activeRequestID)).toEqual({ state: "queued" })
      settleActiveRequest(value, activeRequestID)
      await runCLI(nativeArgs("Enter", "snapshot"), value.dependencies)
      expect(value.enqueueCount()).toBe(2)
    } finally {
      value.close()
    }
  })

  test("recovers a stale pending request only after explicit resolution, then dispatches once", async () => {
    const value = pipeline()
    try {
      const staleRequestID = "8fc30312-7715-4a1a-a12f-2bb8e53f17c2"
      const staleOperation: NativeOperation = {
        kind: "key",
        window: value.windowReference,
        snapshotID: "snapshot-before-crash",
        key: "Enter",
      }
      expect(value.seedPendingRequest(staleRequestID, staleOperation)).toEqual({ state: "queued" })
      value.advanceBrokerClock(2_001)

      const replacementID = "replacement-adapter"
      value.broker.attach({
        binding,
        adapterID: replacementID,
        windows: [value.windowReference],
        capabilities: { modifiedKeys: true },
      })
      expect(value.broker.status(binding)).toMatchObject({ ready: true, adapterID: replacementID })
      expect(value.broker.result(binding, staleRequestID)).toEqual({
        state: "completed",
        result: {
          delivery: "not-delivered",
          message: "Desktop adapter heartbeat expired before dispatch",
        },
      })
      expect(
        value.broker.poll({
          binding,
          adapterID: replacementID,
          windows: [value.windowReference],
        }),
      ).toBeNull()
      await expect(
        runCLI(nativeArgs("Enter", "snapshot-before-resolution"), value.dependencies),
      ).rejects.toThrow("previous native interaction is unresolved")
      expect(value.enqueueCount()).toBe(0)

      await runCLI(
        ["native-resolve", "--root", root, "--request", staleRequestID],
        value.dependencies,
      )
      expect(value.leaseState()).toBe("idle")

      const requestCountBefore = value.enqueueCount()
      const nextRequest = runCLI(nativeArgs("Enter", "fresh-snapshot"), value.dependencies)
      for (
        let attempt = 0;
        attempt < 100 && value.enqueueCount() === requestCountBefore;
        attempt++
      ) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1))
      }
      expect(value.enqueueCount()).toBe(requestCountBefore + 1)
      const command = value.broker.poll({
        binding,
        adapterID: replacementID,
        windows: [value.windowReference],
      })
      expect(command).toMatchObject({ operation: { kind: "key", key: "Enter" } })
      if (command === null) throw new Error("Fresh request was not dispatched")
      value.broker.complete({
        binding,
        adapterID: replacementID,
        requestID: command.requestID,
        result: { delivery: "delivered" },
      })
      await nextRequest
      expect(value.enqueueCount()).toBe(requestCountBefore + 1)
      expect(value.leaseState()).toBe("idle")
    } finally {
      value.close()
    }
  })
})
