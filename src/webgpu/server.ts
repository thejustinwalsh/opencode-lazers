import { timedRpc } from "../diagnostics/stall-probe.ts"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { InferenceBroker, RendererOwnershipLost, failed } from "./broker.ts"
import {
  GENERATION_RESULT_CONTRACT_REVISION,
  LocalInference,
  RendererInference,
  rendererOwnershipLostType,
} from "./rpc.ts"
import type { RpcClient } from "@opencode/client"
import { decodePCM16 } from "./audio.ts"
import { defaultFeatures, FeaturePolicy, FeatureSettings, featureEnabled } from "./features.ts"
import type { LocalFeature } from "./features.ts"
import { sharedScheduler } from "../runner/scheduler-coordinator.ts"
import { InferenceRelay } from "./relay/protocol.ts"
import type { RelayRequestMethod } from "./relay/protocol.ts"
import { LocationInferenceRelay } from "./relay/location.ts"

type RendererClient = RpcClient<typeof RendererInference>

export function registerLocalInference(
  ctx: Pick<Plugin.Context, "rpc" | "storage" | "options">,
  resolveWorker?: () => Promise<RpcClient<typeof RendererInference>>,
  /** Process-core broker shared by every location; its owner closes it. */
  sharedBroker?: InferenceBroker,
) {
  return Effect.gen(function* () {
    const broker = sharedBroker ?? new InferenceBroker()
    const stored = yield* ctx.storage.get("webgpu.features")
    const saved = FeatureSettings.safeParse(stored)
    const policy = new FeaturePolicy(
      saved.success
        ? saved.data
        : defaultFeatures(stored === undefined && ctx.options.webgpu === true),
      (value) => Effect.runPromise(ctx.storage.set("webgpu.features", value)),
      (value) => {
        broker.cancelWhere(
          (job) => !featureEnabled(value, job.feature),
          "This local inference feature was turned off in Settings → LAZERS.",
        )
      },
    )
    const disabled = (feature: LocalFeature) =>
      featureEnabled(policy.read(), feature)
        ? undefined
        : `LAZERS ${feature} is turned off in Settings → LAZERS.`
    let emitRelayEvent: ((event: "available" | "cancelled", requestID: string) => void) | undefined
    const relay = resolveWorker
      ? undefined
      : new LocationInferenceRelay((event, requestID) => emitRelayEvent?.(event, requestID))
    if (relay) {
      const registration = yield* ctx.rpc.register(InferenceRelay, {
        discover: () => Effect.sync(() => relay.discover()),
        claim: ({ requestID, claimToken }) => Effect.sync(() => relay.claim(requestID, claimToken)),
        begin: ({ requestID, claimToken }) => Effect.sync(() => relay.begin(requestID, claimToken)),
        complete: ({ requestID, claimToken, completion }) =>
          Effect.sync(() => relay.complete(requestID, claimToken, completion)),
        recover: ({ requestID, claimToken }) =>
          Effect.sync(() => relay.recover(requestID, claimToken)),
        renew: ({ requestID, claimToken }) => Effect.sync(() => relay.renew(requestID, claimToken)),
        acknowledge: ({ requestID }) => Effect.sync(() => relay.acknowledge(requestID)),
      })
      emitRelayEvent = (event, requestID) => {
        void Effect.runPromise(registration.events.emit(event, { requestID })).catch(() => {})
      }
      yield* Effect.acquireRelease(Effect.succeed(relay), (activeRelay) =>
        Effect.sync(() => activeRelay.close()),
      )
    }
    const invokeWorker = async <K extends RelayRequestMethod>(
      method: K,
      input: Parameters<RendererClient[K]>[0],
      signal: AbortSignal,
    ): Promise<Awaited<ReturnType<RendererClient[K]>>> => {
      if (relay)
        return (await relay.forward(method, input, signal)) as Awaited<
          ReturnType<RendererClient[K]>
        >
      const client = await resolveWorker!()
      const call = client[method] as (
        value: Parameters<RendererClient[K]>[0],
        options: { signal: AbortSignal },
      ) => Promise<unknown>
      return (await call(input, { signal })) as Awaited<ReturnType<RendererClient[K]>>
    }
    yield* timedRpc(ctx.rpc).register(LocalInference, {
      settings: () => Effect.promise((signal) => invokeWorker("settings", {}, signal)),
      configure: (input) => Effect.promise((signal) => invokeWorker("configure", input, signal)),
      speak: (input) =>
        Effect.promise(async (signal) => {
          try {
            return await invokeWorker("speak", input, signal)
          } catch (error) {
            return failed(String(error))
          }
        }),
      transcribe: (input) =>
        Effect.promise(async (signal) => {
          try {
            return await invokeWorker("transcribe", input, signal)
          } catch (error) {
            return failed(String(error))
          }
        }),
    })
    yield* timedRpc(ctx.rpc).register(RendererInference, {
      settings: () => Effect.sync(policy.read),
      configure: (input) => Effect.promise(() => policy.configure(input)),
      speak: (input) =>
        Effect.promise((signal) =>
          disabled("readAloud")
            ? Promise.resolve(failed(disabled("readAloud")!))
            : broker.generate({ ...input, mode: "speak" }, signal),
        ),
      demand: () => Effect.sync(() => broker.demand()),
      contract: () => Effect.succeed({ revision: GENERATION_RESULT_CONTRACT_REVISION }),
      transcribe: (input) =>
        Effect.promise(async (signal) => {
          const error = disabled("dictation")
          if (error) return failed(error)
          try {
            decodePCM16(input.audioBase64)
            return await broker.generate(
              {
                ...input,
                prompt: "Transcribe the audio verbatim.",
                maxTokens: 512,
                mode: "transcribe",
              },
              signal,
            )
          } catch (error) {
            return failed(String(error))
          }
        }),
      attach: ({ owner, contractRevision }) =>
        Effect.sync(() => {
          if (contractRevision !== GENERATION_RESULT_CONTRACT_REVISION)
            throw Error(
              `Incompatible renderer completion contract ${contractRevision}; expected ${GENERATION_RESULT_CONTRACT_REVISION}`,
            )
          if (!policy.read().enabled) throw Error("Local WebGPU inference is turned off")
          broker.attach(owner)
          return {}
        }),
      detach: ({ owner, error }) =>
        Effect.sync(() => {
          try {
            broker.detach(owner, error)
          } catch (cause) {
            // This token no longer owns a mailbox attachment. Acknowledge the
            // no-op without detaching the replacement owner.
            if (!(cause instanceof RendererOwnershipLost)) throw cause
          }
          return {}
        }),
      poll: ({ owner, available }, context) =>
        Effect.try({ try: () => broker.poll(owner, available), catch: (error) => error }).pipe(
          Effect.catch((error) =>
            error instanceof RendererOwnershipLost
              ? Effect.fail(context.error(rendererOwnershipLostType, error.message, {}))
              : Effect.die(error),
          ),
        ),
      complete: ({ owner, id, result }) =>
        Effect.sync(() => {
          broker.complete(owner, id, result)
          return {}
        }),
    })
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        return sharedScheduler.register(
          JSON.stringify(["inference-settings", crypto.randomUUID()]),
          {
            intervalMs: 1000,
            run: async () => {
              broker.expire()
            },
          },
        )
      }),
      (registration) =>
        Effect.promise(async () => {
          await registration.dispose()
          if (!sharedBroker) broker.close()
        }),
    )
  })
}
