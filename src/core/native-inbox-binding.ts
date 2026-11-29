import type { Plugin } from "@opencode/plugin/effect"
import type { NativeInboxDependencies } from "../runner/native.ts"

const bindings = new WeakMap<object, NativeInboxDependencies>()

/** Binds an in-memory native host client to this plugin context without serializing it into config. */
export function bindNativeInboxDependencies<C extends Plugin.Context>(
  context: C,
  dependencies: NativeInboxDependencies,
): C {
  const bound = { ...context }
  bindings.set(bound, dependencies)
  return bound
}

export function nativeInboxDependenciesFor(
  context: Plugin.Context,
): NativeInboxDependencies | undefined {
  return bindings.get(context)
}
