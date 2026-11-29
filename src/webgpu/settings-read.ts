import type { Features } from "./features.ts"

type Entry = { pending?: Promise<Features>; value?: Features; readAt: number }
type Reads = { weak: WeakMap<WeakKey, Entry>; fixed: Map<unknown, Entry> }
const registryKey = Symbol.for("opencode-lazers.inference-settings-read.v1")
const host = globalThis as typeof globalThis & { [registryKey]?: Reads | Map<unknown, Entry> }
const weakKey = (key: unknown): key is WeakKey =>
  (typeof key === "object" && key !== null) ||
  typeof key === "function" ||
  (typeof key === "symbol" && Symbol.keyFor(key) === undefined)
const previous = host[registryKey]
const reads: Reads =
  previous && !(previous instanceof Map) ? previous : { weak: new WeakMap(), fixed: new Map() }
// This is an ephemeral cache, not persisted settings. Retire strong owner keys from loaded copies.
if (previous instanceof Map) {
  for (const [key, entry] of previous) {
    if (weakKey(key)) reads.weak.set(key, entry)
    else reads.fixed.set(key, entry)
  }
  previous.clear()
}
host[registryKey] = reads
export const defaultSettingsAuthority = Symbol.for(
  "opencode-lazers.inference-settings-authority.v1",
)

/** Settings polling shares an in-flight read and at most one value per poll interval. */
export function readFeatureSettings(
  authority: unknown,
  read: () => Promise<Features>,
  now = performance.now(),
): Promise<Features> {
  let entry = weakKey(authority) ? reads.weak.get(authority) : reads.fixed.get(authority)
  if (!entry) {
    entry = { readAt: -Infinity }
    if (weakKey(authority)) reads.weak.set(authority, entry)
    else reads.fixed.set(authority, entry)
  }
  if (entry.pending) return entry.pending
  if (entry.value && now - entry.readAt < 1000) return Promise.resolve(entry.value)
  const target = entry
  const pending = Promise.resolve()
    .then(read)
    .then((value) => {
      target.value = value
      target.readAt = now
      return value
    })
    .finally(() => {
      if (target.pending === pending) target.pending = undefined
    })
  entry.pending = pending
  return pending
}
