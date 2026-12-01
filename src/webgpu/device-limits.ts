/**
 * WebGPU gives a device the default limits unless larger ones are requested: a 128 MiB storage
 * buffer binding and a 256 MiB buffer, whatever the adapter supports.
 *
 * With `bytes`, the largest single buffer the model can need, the request is that size: never
 * below the WebGPU default and never above the adapter. With no `bytes` it is the adapter's own
 * limits.
 */
export async function adapterBufferLimits(
  bytes?: number,
  gpu: Pick<GPU, "requestAdapter"> | undefined = globalThis.navigator?.gpu,
): Promise<Record<string, number>> {
  const adapter = await gpu?.requestAdapter()
  if (!adapter) return {}
  const { maxStorageBufferBindingSize: binding, maxBufferSize: buffer } = adapter.limits
  if (bytes === undefined) return { maxStorageBufferBindingSize: binding, maxBufferSize: buffer }
  return {
    maxStorageBufferBindingSize: Math.min(binding, Math.max(bytes, DEFAULT_BINDING)),
    maxBufferSize: Math.min(buffer, Math.max(bytes, DEFAULT_BUFFER)),
  }
}

const DEFAULT_BINDING = 134_217_728
const DEFAULT_BUFFER = 268_435_456
