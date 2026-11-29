import { getOwner, onCleanup } from "solid-js"

type KeyHandler = (event: KeyboardEvent) => void

export type ModifierTracker = {
  /** True while Shift is held. Cleared on window blur or when the page is hidden. */
  shift(): boolean
  /** Capture-phase window keydown, run after the modifier state updates. */
  onKeyDown(handler: KeyHandler): void
  /** Capture-phase window keyup, run after the modifier state updates. */
  onKeyUp(handler: KeyHandler): void
  /** Window blur, run after the modifier state resets. */
  onBlur(handler: () => void): void
}

const trackers = new WeakMap<AbortSignal, ModifierTracker>()

/**
 * One set of window key listeners per plugin lifetime, shared by every control that reads
 * modifiers or hold-to-talk keys. The host calls a composer pill's `run()` without the click
 * event, so a pill learns about Shift from here.
 */
export function modifierTracker(owner: { readonly signal: AbortSignal }): ModifierTracker {
  const existing = trackers.get(owner.signal)
  if (existing) return existing
  let shift = false
  let ended = false
  const down: KeyHandler[] = []
  const up: KeyHandler[] = []
  const blur: Array<() => void> = []
  const tracker: ModifierTracker = {
    shift: () => shift,
    onKeyDown: (handler) => {
      if (!ended) down.push(handler)
    },
    onKeyUp: (handler) => {
      if (!ended) up.push(handler)
    },
    onBlur: (handler) => {
      if (!ended) blur.push(handler)
    },
  }
  trackers.set(owner.signal, tracker)
  const bindings = new AbortController()
  const end = () => {
    if (ended) return
    ended = true
    bindings.abort()
    shift = false
    down.length = 0
    up.length = 0
    blur.length = 0
    trackers.delete(owner.signal)
    owner.signal.removeEventListener("abort", end)
  }
  owner.signal.addEventListener("abort", end, { once: true })
  if (getOwner()) onCleanup(end)
  if (owner.signal.aborted) end()
  if (typeof window === "undefined") return tracker
  const options = { signal: bindings.signal }
  const reset = () => {
    shift = false
  }
  window.addEventListener(
    "keydown",
    (event) => {
      shift = event.shiftKey
      for (const handler of down) handler(event)
    },
    { capture: true, ...options },
  )
  window.addEventListener(
    "keyup",
    (event) => {
      shift = event.shiftKey
      for (const handler of up) handler(event)
    },
    { capture: true, ...options },
  )
  window.addEventListener(
    "blur",
    () => {
      reset()
      for (const handler of blur) handler()
    },
    options,
  )
  if (typeof document !== "undefined")
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "hidden") reset()
      },
      options,
    )
  return tracker
}
