import type { DemoMessageBody } from "../../src/lib/demo-protocol"

export function takeover(
  pause: () => void,
  reset: () => void,
  post: (message: DemoMessageBody) => void,
) {
  let timer = 0
  function release() {
    if (!timer) return
    clearTimeout(timer)
    timer = 0
    post({ type: "control", manual: false })
  }
  function interact(event: Event) {
    if (!event.isTrusted || (!timer && event.type === "pointermove")) return
    if (!timer) pause()
    if (!timer || event.type === "pointerdown" || event.type === "keydown") {
      post({ type: "control", manual: true })
    }
    clearTimeout(timer)
    timer = window.setTimeout(() => {
      release()
      reset()
    }, 90000)
  }
  for (const type of [
    "pointerdown",
    "pointermove",
    "keydown",
    "wheel",
    "touchstart",
    "touchmove",
    "click",
    "input",
  ])
    window.addEventListener(type, interact, { capture: true, passive: true })
  return { release, manual: () => Boolean(timer) }
}
