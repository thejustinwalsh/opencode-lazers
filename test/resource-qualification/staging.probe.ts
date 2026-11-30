import assert from "node:assert/strict"
import { heapStats } from "bun:jsc"
import { installedWeights } from "./installed.ts"

// No GPU is available in Bun. The queue measures submitted byte lifetimes, not
// driver/physical allocations; source WeakRefs observe actual reader buffers.
const library = await installedWeights(process.argv[2])
const tensorBytes = 8 * 1024 * 1024
const chunkBytes = 1024 * 1024
const names = ["a", "b", "c", "d", "e", "f", "table"]
const header = Buffer.from(
  JSON.stringify(
    Object.fromEntries(
      names.map((name, i) => [
        name,
        {
          dtype: "F32",
          shape: [tensorBytes / 4],
          data_offsets: [i * tensorBytes, (i + 1) * tensorBytes],
        },
      ]),
    ),
  ),
)
const prefix = Buffer.alloc(8 + header.length)
prefix.writeBigUInt64LE(BigInt(header.length))
prefix.set(header, 8)
const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
async function memory() {
  for (let i = 0; i < 3; i++) {
    await turn()
    Bun.gc(true)
  }
  return heapStats().extraMemorySize
}
const startMemory = await memory()
const series = []
for (const scenario of ["load-unload", "swap", "cancel"]) {
  const model = new library.at()
  const cpu = new library.it({ dtype: "f32", elems: tensorBytes / 4, dims: [tensorBytes / 4] })
  for (const name of names) {
    const shape = { dtype: "f32" as const, elems: tensorBytes / 4, dims: [tensorBytes / 4] }
    model[name] = name === "table" ? cpu : new library.st(shape)
  }
  const chunks: WeakRef<Uint8Array>[] = []
  let peakLiveChunks = 0
  let peakExtraMemory = 0
  let reads = 0
  let pending = 0
  let peakPending = 0
  let gpuBytes = 0
  let peakGpuBytes = 0
  let fences = 0
  const root = {
    device: {
      pushErrorScope() {},
      popErrorScope: async () => null,
      queue: {
        writeBuffer(
          buffer: { bytes: number },
          _offset: number,
          data: ArrayBuffer,
          offset: number,
          size: number,
        ) {
          peakExtraMemory = Math.max(peakExtraMemory, heapStats().extraMemorySize)
          const values = new Float32Array(data, offset, size / 4)
          assert.ok(
            values.every((value) => value === 1),
            "uploaded tensor values",
          )
          buffer.bytes = size
          gpuBytes += size
          peakGpuBytes = Math.max(peakGpuBytes, gpuBytes)
          pending += size
          peakPending = Math.max(peakPending, pending)
        },
        async onSubmittedWorkDone() {
          await turn()
          pending = 0
          fences++
        },
      },
    },
    createBuffer() {
      const buffer = {
        bytes: 0,
        $usage: () => buffer,
        destroy() {
          gpuBytes -= buffer.bytes
          buffer.bytes = 0
        },
      }
      return buffer
    },
    unwrap: (buffer: unknown) => buffer,
  }
  // Match a factory's scope: the lazy state dict is not part of the live model.
  {
    const weights = await library.ft(
      {
        async read(begin, end) {
          const extra = await memory()
          peakExtraMemory = Math.max(peakExtraMemory, extra)
          peakLiveChunks = Math.max(peakLiveChunks, chunks.filter((ref) => ref.deref()).length)
          if (scenario === "cancel" && ++reads === 12) throw new Error("cancelled")
          const bytes = new Uint8Array(end - begin)
          for (let i = 0; i < bytes.length; i++) {
            const position = begin + i
            bytes[i] =
              position < prefix.length
                ? prefix[position]!
                : [0, 0, 128, 63][(position - prefix.length) % 4]!
          }
          if (begin >= prefix.length || end > prefix.length + chunkBytes)
            chunks.push(new WeakRef(bytes))
          return bytes
        },
      },
      { chunkBytes },
    )
    const load = model.loadStateDict(weights, { root })
    if (scenario === "cancel") await assert.rejects(load, /cancelled/)
    else {
      await load
      assert.ok(
        cpu.data.every((value) => value === 1),
        "required CPU table survives GPU upload",
      )
    }
  }
  const steadyPending = pending
  const residentGpuBytes = gpuBytes
  const steadyExtraMemory = await memory()
  model.dispose()
  model.dispose()
  assert.throws(() => cpu.data, /not loaded/)
  assert.equal(gpuBytes, 0)
  const afterUnloadExtraMemory = await memory()
  series.push({
    scenario,
    peakLiveChunks,
    peakPending,
    steadyPending,
    residentGpuBytes,
    peakGpuBytes,
    fences,
    peakExtraMemory,
    steadyExtraMemory,
    afterUnloadExtraMemory,
  })
}
console.log(JSON.stringify({ tensorBytes, chunkBytes, startMemory, series }))
