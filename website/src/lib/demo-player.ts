import type { DemoDef } from "../demos"
import { frameStyle } from "./demo-fit"

// One document owns the WebGPU device, WASM memory, plugin VM and canvas.
// Keep it alive when another figure wins, including on engines without moveBefore.
let frame: HTMLIFrameElement | undefined
let target: { el: HTMLElement; def: DemoDef; chapter?: string } | undefined
let listening = false
let resize: ResizeObserver | undefined

function position() {
  if (!target || !frame) return
  const { el, def } = target
  const rect = el.getBoundingClientRect()
  Object.assign(frame.style, frameStyle(def.size, rect.width / def.size.width), {
    top: rect.top + scrollY + "px",
    left: rect.left + scrollX + "px",
  })
}
function send() {
  if (!frame || !listening || !target) return
  frame.contentWindow?.postMessage(
    { demo: true, type: "show", story: target.def.story, chapter: target.chapter },
    location.origin,
  )
  target.chapter = undefined
}
const nearby = new Set<string>()
function warm() {
  if (!listening) return
  for (const story of nearby)
    frame?.contentWindow?.postMessage({ demo: true, type: "preload", story }, location.origin)
  nearby.clear()
}
export function preload(story?: string) {
  if (story) {
    nearby.add(story)
    warm()
  }
  if (frame) return
  frame = document.createElement("iframe")
  frame.src = new URL("demo/index.html#shared", document.baseURI).href
  frame.title = "LAZERS interactive demo"
  frame.hidden = true
  Object.assign(frame.style, {
    position: "absolute",
    border: "0",
    transformOrigin: "top left",
    zIndex: "1",
    background: "#161616",
    colorScheme: "dark",
  })
  resize = new ResizeObserver(position)
  resize.observe(document.body)
  document.body.append(frame)
}
export function present(el: HTMLElement, def: DemoDef, label: string, chapter?: string) {
  preload()
  if (target) resize?.unobserve(target.el)
  target = { el, def, chapter }
  const node = frame!
  node.title = label
  node.dataset.story = def.story
  node.hidden = false
  node.style.opacity = "0"
  resize?.observe(el)
  position()
  send()
  return node
}
export function park(el: HTMLElement) {
  if (target?.el !== el || !frame) return
  resize?.unobserve(el)
  frame.hidden = true
  frame.contentWindow?.postMessage({ demo: true, type: "pause" }, location.origin)
  target = undefined
}

window.addEventListener("message", (event) => {
  if (
    !frame ||
    event.source !== frame.contentWindow ||
    event.origin !== location.origin ||
    event.data?.demo !== true
  )
    return
  if (event.data.type === "listening") {
    listening = true
    warm()
    send()
  }
  if (event.data.type === "fallback") {
    frame.remove()
    resize?.disconnect()
    target = undefined
    frame = undefined
    listening = false
    window.dispatchEvent(new Event("demo-fallback"))
  }
})
