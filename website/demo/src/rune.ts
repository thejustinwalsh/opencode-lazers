import { dataAt, T0 } from "./story"
import type { Story } from "./story"
import { nativeRead, taskID } from "./panels/tasks-answers"
import type { TasksData } from "./panels/tasks-answers"
import { takeover } from "./takeover"
import type { DemoMessageBody } from "../../src/lib/demo-protocol"

declare global {
  interface Window {
    demoRead: (method: string, input: string) => string
    updatePanel: (panel: string, value: string) => void
    panelDrawn: (panel: string) => void
  }
}

// One browser document and one OpenCode VM serve all panels. Only story
// boundaries cross the JS/WASM bridge. The plugin handles input and drawing.
export async function rune(initial?: string, at?: string, settled = false) {
  const root = new URL("./stories/", location.href)
  const base = document.createElement("base")
  base.href = new URL("../rune/", location.href).href
  document.head.append(base)
  document.documentElement.style.fontSize = document.body.style.fontSize = "16px"
  let story: Story | undefined
  let time = 0,
    started = 0,
    timer = 0,
    watchdog = 0,
    revision = 0,
    request = 0,
    index = -1
  let ready = false,
    playing = false,
    still = false
  const media = matchMedia("(prefers-reduced-motion: reduce)")
  const post = (message: DemoMessageBody) => {
    if (story && parent !== window)
      parent.postMessage({ demo: true, story: story.id, ...message }, location.origin)
  }
  function pause() {
    if (timer) time += performance.now() - started
    clearTimeout(timer)
    timer = 0
  }
  function schedule() {
    if (!story || !ready || timer || !playing || controls.manual() || still) return
    const end = story.end
    const next = story.steps.find((step) => step.at > time)?.at ?? end
    started = performance.now()
    timer = window.setTimeout(
      () => {
        timer = 0
        show(next === end ? 0 : next, next === end)
      },
      Math.max(0, next - time),
    )
  }
  function show(t: number, reset: boolean) {
    if (!story) return
    time = t
    const i = story.chapters.findLastIndex((c) => c.at <= t)
    const chapter = story.chapters[i]!
    if (reset || index !== i) {
      index = i
      post({ type: "chapter", name: chapter.name, index, ms: chapter.ms })
    }
    const step = story.steps.findLast((step) => step.at <= t)
    const frame =
      story.panel === "tasks"
        ? {
            inspect: chapter.task?.inspect ?? false,
            id: chapter.task ? taskID(chapter.task.n) : undefined,
          }
        : step?.rune
    window.updatePanel(story.panel, JSON.stringify({ ...frame, revision: ++revision, reset }))
    schedule()
  }
  function seek(name?: string) {
    if (!story) return
    const chapter =
      (name === "final" ? story.chapters.at(-1) : story.chapters.find((c) => c.name === name)) ??
      story.chapters[0]!
    pause()
    controls.release()
    show(chapter.at + (still ? chapter.ms - 1 : 0), true)
  }
  const controls = takeover(pause, () => seek(still ? "final" : undefined), post)
  function loaded() {
    if (!story || ready) return
    clearTimeout(watchdog)
    ready = true
    performance.mark(story.panel + "-data-ready")
    post({ type: "ready", chapters: story.chapters, ...story.size })
    schedule()
  }
  // Keep the poster visible through the paint following the first data read.
  function afterPaint() {
    if (!ready) {
      const id = request
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (id === request) loaded()
        }),
      )
    }
  }
  window.panelDrawn = (panel) => {
    if (panel === story?.panel && panel !== "tasks") afterPaint()
  }
  window.demoRead = (method, input) => {
    if (story?.panel !== "tasks") return ""
    const output = nativeRead(
      dataAt(story, tick()) as TasksData,
      method,
      JSON.parse(input),
      T0 + tick(),
    )
    if (!output) return ""
    if (method === "nativeDetail") afterPaint()
    return JSON.stringify({ output })
  }
  function tick() {
    return Math.floor(time)
  }
  const cache = new Map<string, Promise<Story>>()
  function load(id: string) {
    const cached = cache.get(id)
    if (cached) return cached
    const url = new URL(id + (id === "hero" ? "" : ".rune") + ".json", root)
    const request = fetch(url)
      .then(async (r) => {
        if (!r.ok) throw Error("Missing story " + id)
        return (await r.json()) as Story
      })
      .catch((error) => {
        cache.delete(id)
        throw error
      })
    cache.set(id, request)
    return request
  }
  async function boot() {
    const [app, archive] = await Promise.all([
      import(/* @vite-ignore */ new URL("app.js", base.href).href),
      fetch(new URL("runtime.bin", base.href)),
    ])
    if (!archive.ok || !archive.body) throw Error("Missing Rune playground")
    const wasm = new Response(archive.body.pipeThrough(new DecompressionStream("gzip")), {
      headers: { "Content-Type": "application/wasm" },
    })
    await app.default({ module_or_path: wasm })
    if (!app.playground_mode()) throw Error("Expected offline playground")
    app.start()
  }
  const host = boot()
  function fail(error: unknown) {
    console.warn("Rune playground unavailable", error)
    if (!initial) parent.postMessage({ demo: true, type: "fallback" }, location.origin)
    else {
      const params = new URLSearchParams(location.hash.slice(1))
      params.set("solid", "1")
      const fallback = new URL(location.href)
      fallback.searchParams.set("solid", "1")
      fallback.hash = params.toString()
      location.replace(fallback.href)
    }
  }
  async function select(id: string, chapter?: string) {
    if (!/^[a-z0-9-]+$/.test(id)) return
    const token = ++request
    pause()
    controls.release()
    clearTimeout(watchdog)
    ready = false
    playing = true
    // Include the story fetch and WASM startup in the mount deadline.
    watchdog = window.setTimeout(() => fail(Error("Panel did not mount: " + id)), 20000)
    const next = await load(id).catch((error) => {
      if (token === request) throw error
    })
    if (!next || token !== request) return
    await host
    if (token !== request) return
    story = next
    still = settled || media.matches
    seek(chapter ?? (still ? "final" : undefined))
  }
  addEventListener("message", (event) => {
    if (event.origin !== location.origin || event.source !== parent || event.data?.demo !== true)
      return
    const msg = event.data
    if (!initial && msg.type === "preload" && /^[a-z0-9-]+$/.test(msg.story))
      void load(msg.story).catch(() => {})
    if (!initial && msg.type === "show") void select(msg.story, msg.chapter).catch(fail)
    if (msg.type === "pause") {
      playing = false
      pause()
      if (!initial) {
        request++
        clearTimeout(watchdog)
        controls.release()
        story = undefined
        ready = false
        window.updatePanel?.("", "")
      }
    }
    if (msg.type === "play") {
      playing = true
      schedule()
    }
    if (msg.type === "seek") seek(msg.chapter)
  })
  media.addEventListener("change", () => {
    still = settled || media.matches
    seek(still ? "final" : undefined)
  })
  if (!initial) parent.postMessage({ demo: true, type: "listening" }, location.origin)
  if (initial) await select(initial, at).catch(fail)
  else await host.catch(fail)
}
