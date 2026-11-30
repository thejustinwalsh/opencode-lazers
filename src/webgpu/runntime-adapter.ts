import tgpu, { type TgpuRoot } from "typegpu"
import { adapterBufferLimits, D1_MAX_BUFFER_BYTES } from "./device-limits"
import { createD1Decider, createLfm3Omni, initRunntime, models } from "runntime/zoo"
import type { Lfm3Omni, RangeSource, WeightCache } from "runntime/zoo"
import { cachedRange } from "./files-fetch.ts"
import {
  DECISION_FILES,
  MODEL_FILES,
  LFM3_TOKENIZER_REVISION,
  LFM3_TOKENIZER_URL,
} from "./manifest.ts"
import { CleanupUncertainError } from "./lifecycle.ts"

export type ModelFileID = (typeof MODEL_FILES)[number]["id"]
export type ModelFileRead = (
  id: string,
  offset: number,
  length: number,
  signal?: AbortSignal,
) => Promise<string>

/** Share the IPC budget across ruNNtime's concurrent tensor/chunk/embedding reads,
 * rather than granting cachedRange's four prefetch slots to every range. */
function boundedModelRead(read: ModelFileRead, lifetime: AbortSignal): ModelFileRead {
  let active = 0
  const waiting = new Set<() => void>()
  const acquire = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted()
      const start = () => {
        waiting.delete(start)
        signal.removeEventListener("abort", abort)
        active++
        resolve()
      }
      const abort = () => {
        waiting.delete(start)
        reject(signal.reason)
      }
      if (active < 4) start()
      else {
        waiting.add(start)
        signal.addEventListener("abort", abort, { once: true })
      }
    })
  return async (id, offset, length, signal = lifetime) => {
    await acquire(signal)
    try {
      signal.throwIfAborted()
      return await read(id, offset, length, signal)
    } finally {
      active--
      waiting.values().next().value?.()
    }
  }
}

/** Adapts the renderer's verified, lease-protected cache to ruNNtime's public half-open ranges. */
export function cachedModelRangeSource(
  id: ModelFileID | (typeof DECISION_FILES)[number]["id"],
  read: ModelFileRead,
  signal: AbortSignal,
): RangeSource {
  const boundedRead = boundedModelRead(read, signal)
  return {
    async read(begin, end) {
      if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end < begin)
        throw new Error("Invalid ruNNtime model byte range")
      signal.throwIfAborted()
      const expected = end - begin
      let bytes: Uint8Array | undefined
      let offset = 0
      for await (const chunk of cachedRange(boundedRead, id, begin, end - 1, signal)) {
        if (!bytes && chunk.byteLength === expected) bytes = chunk
        else {
          bytes ??= new Uint8Array(expected)
          bytes.set(chunk, offset)
        }
        offset += chunk.byteLength
      }
      signal.throwIfAborted()
      if (offset !== expected)
        throw new Error(`Verified model cache returned ${offset} of ${expected} requested bytes`)
      return bytes ?? new Uint8Array()
    },
  }
}

type LoadOptions = {
  read: ModelFileRead
  signal: AbortSignal
  onProgress?: (name: string, done: number, total: number) => void
}

const TOKENIZER_CACHE_ID = `lazers/lfm3-tokenizer/${LFM3_TOKENIZER_REVISION}`
// The pinned zoo loader derives JSON keys from tokenizerPath, not opts.cacheId.
const TOKENIZER_CACHE_KEY = `json/lfm3-base-v1/${LFM3_TOKENIZER_URL.replace(/^https?:\/\//, "")}`

/** Keeps only the fixed, non-weight tokenizer JSON in memory; GGUF ranges always stream from disk. */
class PinnedTokenizerCache implements WeightCache {
  #key: string | undefined
  #bytes: ArrayBuffer | undefined
  #loading: Promise<ArrayBuffer> | undefined

  async get(key: string): Promise<ArrayBuffer | undefined> {
    if (key !== this.#key || !this.#bytes) return undefined
    return this.#bytes.slice(0)
  }

  async getOrCompute(key: string, compute: () => Promise<ArrayBufferView>): Promise<ArrayBuffer> {
    if (key !== TOKENIZER_CACHE_KEY) {
      const value = await compute()
      // Our verified ranges already own exact-size buffers. Do not duplicate an
      // entire weight range just to satisfy the cache interface; retain nothing.
      if (
        value.buffer instanceof ArrayBuffer &&
        value.byteOffset === 0 &&
        value.byteLength === value.buffer.byteLength
      )
        return value.buffer
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer
    }
    if (this.#key === key && this.#bytes) return this.#bytes.slice(0)
    if (this.#loading) return (await this.#loading).slice(0)
    this.#key = key
    this.#loading = compute()
      .then(
        (value) =>
          value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer,
      )
      .then((bytes) => {
        this.#bytes = bytes
        return bytes
      })
      .finally(() => {
        this.#loading = undefined
      })
    return (await this.#loading).slice(0)
  }

  async deletePrefix(prefix: string): Promise<void> {
    if (this.#key?.startsWith(prefix)) this.#clear()
  }

  async clear(): Promise<void> {
    this.#clear()
  }

  #clear() {
    this.#key = undefined
    this.#bytes = undefined
    this.#loading = undefined
  }
}

const tokenizerCache = new PinnedTokenizerCache()

type OwnedRunntime<T extends { dispose(): Promise<void> }> = {
  engine: T
  lost: Promise<GPUDeviceLostInfo>
  dispose(): Promise<void>
  loseDevice(): void
}

function destroyAfterFailedLoad(root: TgpuRoot, cause: unknown): never {
  try {
    root.destroy()
  } catch (cleanupError) {
    throw new CleanupUncertainError({ dispose: async () => root.destroy() }, cleanupError, cause)
  }
  throw cause
}

async function initializeRoot(signal: AbortSignal, maxBufferBytes?: number): Promise<TgpuRoot> {
  signal.throwIfAborted()
  const requiredLimits = await adapterBufferLimits(maxBufferBytes)
  signal.throwIfAborted()
  const root = await tgpu.init({ device: { optionalFeatures: ["shader-f16"], requiredLimits } })
  try {
    signal.throwIfAborted()
    initRunntime(root)
    return root
  } catch (error) {
    return destroyAfterFailedLoad(root, error)
  }
}

function owned<T extends { dispose(): Promise<void> }>(
  root: TgpuRoot,
  engine: T,
  abortRanges: () => void,
): OwnedRunntime<T> {
  let disposal: Promise<void> | undefined
  return {
    engine,
    lost: root.device.lost,
    loseDevice: () => root.device.destroy(),
    dispose: () => {
      abortRanges()
      if (disposal) return disposal
      disposal = Promise.resolve()
        .then(() => engine.dispose())
        .finally(() => root.destroy())
      return disposal
    },
  }
}

/** Loading observes its caller; successful lazy GGUF reads live until model retirement,
 * not until the original load request's timeout fires. */
function modelRangeLifetime(signal: AbortSignal) {
  const controller = new AbortController()
  const cancelLoad = () => controller.abort(signal.reason)
  signal.addEventListener("abort", cancelLoad, { once: true })
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    loaded: () => signal.removeEventListener("abort", cancelLoad),
  }
}

export async function loadRunntimeOmni({ read, signal, onProgress }: LoadOptions) {
  const root = await initializeRoot(signal)
  const ranges = modelRangeLifetime(signal)
  try {
    signal.throwIfAborted()
    const engine = await createLfm3Omni(
      {
        modelPath: cachedModelRangeSource("model", read, ranges.signal),
        projectorPath: cachedModelRangeSource("projector", read, ranges.signal),
        tokenizerPath: LFM3_TOKENIZER_URL,
        format: "gguf",
      },
      { signal, onProgress, cache: tokenizerCache, cacheId: TOKENIZER_CACHE_ID },
    )
    return owned(root, engine, ranges.abort) satisfies OwnedRunntime<Lfm3Omni>
  } catch (error) {
    ranges.abort()
    return destroyAfterFailedLoad(root, error)
  } finally {
    ranges.loaded()
  }
}

export async function loadRunntimeDecision({ read, signal, onProgress }: LoadOptions) {
  const root = await initializeRoot(signal, D1_MAX_BUFFER_BYTES)
  const ranges = modelRangeLifetime(signal)
  let tokenizerURL: string | undefined
  try {
    signal.throwIfAborted()
    const tokenizer = await cachedModelRangeSource("tokenizer", read, ranges.signal).read(
      0,
      DECISION_FILES[1].bytes,
    )
    tokenizerURL = URL.createObjectURL(
      new Blob([new Uint8Array(tokenizer)], { type: "application/json" }),
    )
    const engine = await createD1Decider(
      {
        ...models.d1.D1_OMNI_600M.Q8,
        modelPath: cachedModelRangeSource("weights", read, ranges.signal),
        tokenizerPath: tokenizerURL,
      },
      { signal, onProgress },
    )
    return owned(root, engine, ranges.abort)
  } catch (error) {
    ranges.abort()
    return destroyAfterFailedLoad(root, error)
  } finally {
    ranges.loaded()
    if (tokenizerURL) URL.revokeObjectURL(tokenizerURL)
  }
}
