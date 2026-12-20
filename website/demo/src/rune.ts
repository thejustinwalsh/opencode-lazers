import { handleCommand } from "./commands"
import { dataAt, T0 } from "./story"
import type { Story } from "./story"
import { nativeRead, taskID } from "./panels/tasks-answers"
import type { TasksData } from "./panels/tasks-answers"
import { takeover } from "./takeover"
import type { DemoMessageBody } from "../../src/lib/demo-protocol"

declare global {
  interface Window {
    demoRead: (method: string, input: string) => string
    updateTasks: (value: string) => void
  }
}

// The plugin draws and handles its own controls. The attract loop only supplies
// recorded RPC answers and chapter selections. No per-frame bridge or network.
export async function rune(
  story: Story<TasksData>,
  at: string | undefined,
  still: boolean,
  post: (message: DemoMessageBody) => void,
) {
  document.documentElement.style.fontSize = "16px"
  document.body.style.fontSize = "16px"
  const base = document.createElement("base")
  base.href = new URL("../rune/", location.href).href
  document.head.append(base)
  const [app, archive] = await Promise.all([
    import(/* @vite-ignore */ new URL("app.js", base.href).href),
    fetch(new URL("tasks.bin", base.href)),
  ])
  if (!archive.ok || !archive.body) throw Error("Missing Rune playground")
  const wasm = new Response(archive.body.pipeThrough(new DecompressionStream("gzip")), {
    headers: { "Content-Type": "application/wasm" },
  })
  await app.default({ module_or_path: wasm })
  if (!app.playground_mode()) throw Error("Expected the offline playground")
  let time = 0,
    started = 0,
    timer = 0,
    playing = parent === window,
    ready = false,
    revision = 0
  let onReady: (() => void) | undefined
  let data = story.initial
  let index = -1
  function pause() {
    if (timer) time += performance.now() - started
    clearTimeout(timer)
    timer = 0
  }
  function schedule() {
    if (!ready || timer || !playing || controls.manual() || still) return
    const next = story.steps.find((step) => step.at > time)?.at ?? story.end
    started = performance.now()
    timer = window.setTimeout(
      () => {
        timer = 0
        show(next === story.end ? 0 : next, next === story.end)
      },
      Math.max(0, next - time),
    )
  }
  function show(t: number, reset: boolean) {
    time = t
    data = dataAt(story, t)
    const i = story.chapters.findLastIndex((c) => c.at <= t)
    const chapter = story.chapters[i]!
    if (reset || index !== i) {
      index = i
      post({ type: "chapter", name: chapter.name, index, ms: chapter.ms })
    }
    window.updateTasks(
      JSON.stringify({
        revision: ++revision,
        reset,
        inspect: chapter.task?.inspect ?? false,
        id: chapter.task ? taskID(chapter.task.n) : undefined,
      }),
    )
    schedule()
  }
  function seek(name: string) {
    const chapter =
      (name === "final" ? story.chapters.at(-1) : story.chapters.find((c) => c.name === name)) ??
      story.chapters[0]!
    pause()
    controls.release()
    show(chapter.at + (still ? chapter.ms - 1 : 0), true)
  }
  const controls = takeover(pause, () => seek(still ? "final" : story.chapters[0]!.name), post)
  window.demoRead = (method, input) => {
    const output = nativeRead(data, method, JSON.parse(input), T0 + time)
    if (!output) return ""
    if (!ready && method === "nativeDetail") {
      ready = true
      onReady?.()
      performance.mark("tasks-data-ready")
      post({ type: "ready", chapters: story.chapters, ...story.size })
      schedule()
    }
    return JSON.stringify({ output })
  }
  addEventListener("message", (event) => {
    if (event.origin !== location.origin || event.source !== parent) return
    handleCommand(event.data, {
      play() {
        playing = true
        schedule()
      },
      pause() {
        playing = false
        pause()
      },
      seek,
    })
  })
  app.start()
  seek(at ?? story.chapters[0]!.name)
  // Plugin packs load asynchronously after start. Surface a failed boot to the
  // same fallback as a missing WASM archive, instead of leaving a blank canvas.
  if (!ready)
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(Error("Tasks panel did not load")), 20000)
      onReady = () => {
        clearTimeout(timeout)
        resolve()
      }
    })
}
