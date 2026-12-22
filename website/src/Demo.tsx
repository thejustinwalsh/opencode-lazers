import { park, preload, present } from "./lib/demo-player"
import { claim, observePlayer } from "./lib/demo-focus"
import * as stylex from "@stylexjs/stylex"
import type { ComponentChildren } from "preact"
import { useEffect, useRef, useState } from "preact/hooks"
import type { DemoDef } from "./demos"
import { fitScale, frameStyle } from "./lib/demo-fit"
import { isDemoMessage } from "./lib/demo-protocol"
import type { ChapterInfo, DemoCommandBody } from "./lib/demo-protocol"
import { bp, color, type } from "./tokens.stylex"

/**
 * A live demo: the real LAZERS panel running in an iframe (/demo/) that replays a recorded story.
 * The page owns only the frame: it creates the iframe when it is near the viewport, plays the most
 * visible frame, pauses otherwise, scales the design-size iframe to fit,
 * draws the replayed pointer above it and lists the story's chapters. No scroll or wheel
 * listeners: IntersectionObserver and ResizeObserver only.
 */
const s = stylex.create({
  figure: {
    margin: 0,
    display: "grid",
    gap: { default: 20, [bp.panels]: "clamp(28px,5vw,76px)" },
    minWidth: 0,
    gridTemplateColumns: { default: "minmax(0,1fr)", [bp.panels]: "minmax(0,1fr) minmax(0,1fr)" },
    alignItems: "center",
  },
  copy: { display: { default: "contents", [bp.panels]: "grid" }, minWidth: 0, gap: 18 },
  controls: { display: "grid", gap: 10, order: 2 },
  left: {
    gridColumn: { default: "auto", [bp.panels]: "1" },
    gridRow: { default: "auto", [bp.panels]: "1" },
  },
  plate: {
    order: 1,
    justifySelf: "center",
    width: "100%",
    maxWidth: "var(--demo-max, 100%)",
    backgroundColor: "#14131c",
    border: `3px solid ${color.ink}`,
    boxShadow: "8px 10px 0 #A3A5F9",
  },
  /* The scaled iframe's box: the aspect ratio lives here, inside the border, so the content
     box matches the design size exactly. */
  view: { position: "relative", overflow: "hidden", width: "100%" },
  plateOnInk: { borderColor: color.peri, boxShadow: `8px 10px 0 ${color.magenta}` },
  /* Narrow: one row of numbered buttons and the active caption above them, so a demo stays
     shorter than the viewport. From 900px the buttons carry their captions in a column. */
  steps: {
    margin: 0,
    padding: 0,
    listStyle: "none",
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(var(--steps), minmax(0, 1fr))",
      [bp.wide]: "minmax(0, 1fr)",
    },
    gap: 8,
  },
  liveCaption: {
    display: { default: "block", [bp.wide]: "none" },
    margin: 0,
    minHeight: "3em",
    fontSize: 15,
    lineHeight: 1.45,
    fontWeight: 600,
  },
  stepText: {
    position: { default: "absolute", [bp.wide]: "static" },
    width: { default: 1, [bp.wide]: "auto" },
    height: { default: 1, [bp.wide]: "auto" },
    overflow: { default: "hidden", [bp.wide]: "visible" },
    clip: { default: "rect(0 0 0 0)", [bp.wide]: "auto" },
    whiteSpace: { default: "nowrap", [bp.wide]: "normal" },
  },
  step: { display: "block" },
  stepButton: {
    appearance: "none",
    display: "grid",
    gridTemplateColumns: { default: "1fr", [bp.wide]: "auto 1fr" },
    justifyItems: { default: "center", [bp.wide]: "stretch" },
    columnGap: 12,
    alignItems: "baseline",
    width: "100%",
    minHeight: 44,
    paddingBlock: 8,
    paddingInline: 12,
    textAlign: "start",
    cursor: "pointer",
    color: "inherit",
    font: "inherit",
    fontSize: 15,
    lineHeight: 1.4,
    backgroundColor: { default: "transparent", ":hover": "rgba(163, 165, 249, 0.18)" },
    borderWidth: 0,
    borderInlineStart: "4px solid transparent",
    position: "relative",
    overflow: "hidden",
  },
  stepActive: { borderInlineStartColor: color.magenta, fontWeight: 650 },
  stepNum: {
    fontFamily: type.face,
    fontStretch: "110%",
    fontStyle: "italic",
    fontWeight: 900,
    color: color.magenta,
  },
  bar: {
    position: "absolute",
    insetInline: 0,
    insetBlockEnd: 0,
    height: 3,
    backgroundColor: color.cyan,
    transformOrigin: "left center",
    transform: "scaleX(0)",
  },
  summary: { fontSize: 15, lineHeight: 1.5, opacity: 0.82, maxWidth: "62ch" },
})

const stepAnimation = stylex.keyframes({
  from: { transform: "scaleX(0)" },
  to: { transform: "scaleX(1)" },
})
const sweep = stylex.keyframes({
  from: { transform: "translateX(-100%)" },
  to: { transform: "translateX(300%)" },
})
const barRun = stylex.create({
  track: {
    position: "absolute",
    insetInline: 0,
    top: 0,
    zIndex: 1,
    height: 3,
    overflow: "hidden",
    pointerEvents: "none",
    backgroundColor: "rgba(25,235,241,0.2)",
  },
  loading: { display: "block", height: "100%", width: "33.333%", backgroundColor: color.cyan },
  sweep: {
    animationName: sweep,
    animationDuration: "1.3s",
    animationTimingFunction: "ease-in-out",
    animationIterationCount: "infinite",
  },
  run: {
    animationName: stepAnimation,
    animationTimingFunction: "linear",
    animationFillMode: "forwards",
    animationDuration: "var(--ms, 0ms)",
  },
  full: { transform: "scaleX(1)" },
})

const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)")

export function Demo({
  def,
  label,
  tone = "paper",
  children,
  flip,
  maxWidth,
}: {
  children: ComponentChildren
  flip?: boolean
  def: DemoDef
  /** Names the figure for assistive technology. */
  label: string
  tone?: "paper" | "ink"
  /** Caps the frame's CSS width (default: the design width, so the panel is never scaled up). */
  maxWidth?: number
}) {
  const plate = useRef<HTMLDivElement>(null)
  const iframe = useRef<HTMLIFrameElement | null>(null)
  const [shared, setShared] = useState(__RUNE_SITE__)
  const [manual, setManual] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [loading, setLoading] = useState(false)
  const [scale, setScale] = useState(0)
  const [chapters, setChapters] = useState<ChapterInfo[]>([])
  const [active, setActive] = useState(-1)
  const [reduced, setReduced] = useState(reducedQuery.matches)
  const pending = useRef<string | undefined>(undefined)
  const live = useRef({ visible: false, ready: false, reduced: reducedQuery.matches })
  live.current.reduced = reduced

  useEffect(() => {
    if (!playing || !shared || live.current.ready) return
    const timer = window.setTimeout(() => {
      if (!live.current.ready) setLoading(true)
    }, 3000)
    return () => window.clearTimeout(timer)
  }, [playing, shared])

  const send = (command: DemoCommandBody) =>
    iframe.current?.contentWindow?.postMessage({ demo: true, ...command }, location.origin)
  const sync = () => {
    if (!live.current.ready || live.current.reduced) return
    send({ type: live.current.visible ? "play" : "pause" })
  }

  useEffect(() => {
    const fallback = () => {
      iframe.current = null
      setPlaying(false)
      setLoading(false)
      setManual(false)
      setActive(-1)
      setShared(false)
      live.current.ready = false
    }
    window.addEventListener("demo-fallback", fallback)
    const onChange = () => setReduced(reducedQuery.matches)
    reducedQuery.addEventListener("change", onChange)
    return () => {
      window.removeEventListener("demo-fallback", fallback)
      reducedQuery.removeEventListener("change", onChange)
    }
  }, [])

  // Scale the design-size iframe to the plate.
  useEffect(() => {
    const el = plate.current
    if (!el) return
    const ro = new ResizeObserver(() =>
      setScale(fitScale(el.getBoundingClientRect().width, def.size)),
    )
    ro.observe(el)
    return () => ro.disconnect()
  }, [def.size.width])

  // Create the iframe one viewport early. The shared observer grants playback to one frame.
  useEffect(() => {
    const el = plate.current
    if (!el || !shared) return
    const near = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) preload(def.story)
      },
      { rootMargin: "100% 0px" },
    )
    near.observe(el)
    const stop = observePlayer(el, (on) => {
      live.current.visible = on
      setPlaying(on)
      live.current.ready = false
      if (on) {
        iframe.current = present(el, def, label, pending.current)
        pending.current = undefined
      } else {
        setLoading(false)
        park(el)
        iframe.current = null
        setActive(-1)
        setManual(false)
      }
    })
    return () => {
      near.disconnect()
      stop()
    }
  }, [shared])

  // The iframe's messages: origin, source and tag are all checked.
  useEffect(() => {
    let restart = 0
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== iframe.current?.contentWindow) return
      const message = event.data
      if (!isDemoMessage(message) || message.story !== def.story) return
      switch (message.type) {
        case "control":
          window.clearTimeout(restart)
          if (message.manual) claim(plate.current)
          setManual(message.manual)
          break
        case "ready":
          setLoading(false)
          setManual(false)
          if (shared && iframe.current) iframe.current.style.opacity = "1"
          live.current.ready = true
          setChapters(message.chapters)
          sync()
          break
        case "chapter":
          setActive(message.index)
          break
        case "end":
          // Replay from the first chapter once the story has finished.
          restart = window.setTimeout(() => {
            live.current.ready = false
            setActive(-1)
            send({ type: "seek", chapter: def.steps[0]!.name })
          }, 350)
          break
      }
    }
    window.addEventListener("message", onMessage)
    return () => {
      window.removeEventListener("message", onMessage)
      window.clearTimeout(restart)
    }
  }, [def.story, scale, shared])

  const seek = (name: string) => {
    const activate = shared && !live.current.visible
    if (activate) pending.current = name
    claim(plate.current)
    setManual(false)
    setActive(def.steps.findIndex((step) => step.name === name))
    if (activate) {
      if (!live.current.visible) plate.current?.scrollIntoView({ block: "center" })
      return
    }
    if (shared && !live.current.ready) {
      iframe.current = present(plate.current!, def, label, name)
      return
    }
    send({ type: "seek", chapter: name })
  }

  const steps = chapters.length
    ? chapters
    : def.steps.map((step, index) => ({ ...step, at: index, ms: 0 }))
  const poster = new URL(
    "panels/" + def.panel + (reduced ? "-final" : "") + "-dark",
    document.baseURI,
  ).href
  const aspect = `${def.size.width} / ${def.size.height}`
  const finalChapter = def.steps[def.steps.length - 1]!.name

  return (
    <figure role="group" aria-label={label} {...stylex.props(s.figure)}>
      <div
        style={{ "--demo-max": `${maxWidth ?? def.size.width + 6}px` }}
        {...stylex.props(s.plate, flip && s.left, tone === "ink" && s.plateOnInk)}
      >
        <div ref={plate} style={{ aspectRatio: aspect }} {...stylex.props(s.view)}>
          {shared && playing && loading && (
            <div role="progressbar" aria-label={"Loading " + label} {...stylex.props(barRun.track)}>
              <span {...stylex.props(barRun.loading, !reduced && barRun.sweep)} />
            </div>
          )}
          <button
            disabled={!shared}
            type="button"
            aria-label={
              "Explore " +
              (def.panel === "models" ? "agents" : def.panel === "review" ? "semantics" : def.panel)
            }
            onClick={() => claim(plate.current)}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              padding: 0,
              border: 0,
              background: "#161616",
              cursor: shared ? "pointer" : "default",
            }}
          >
            <img
              src={poster + ".png"}
              srcSet={poster + "@2x.png 2x"}
              alt=""
              loading={def.panel === "tasks" ? "eager" : "lazy"}
              style={{
                position: "absolute",
                inset: 0,
                transformOrigin: "top left",
                maxWidth: "none",
                ...(scale ? frameStyle(def.size, scale) : { width: "100%", height: "100%" }),
              }}
            />
          </button>
        </div>
      </div>
      <figcaption {...stylex.props(s.copy)}>
        {children}
        <div {...stylex.props(s.controls)}>
          <p aria-hidden="true" {...stylex.props(s.liveCaption)}>
            {steps[Math.max(active, 0)]?.caption}
          </p>
          <ol
            style={{ "--steps": steps.length }}
            aria-label="Steps in this demo"
            {...stylex.props(s.steps)}
          >
            {steps.map((step, index) => (
              <li key={step.name} {...stylex.props(s.step)}>
                <button
                  type="button"
                  aria-current={index === active ? "step" : undefined}
                  disabled={!shared}
                  onClick={() => seek(step.name)}
                  {...stylex.props(s.stepButton, index === active && s.stepActive)}
                >
                  <span aria-hidden="true" {...stylex.props(s.stepNum)}>
                    {index + 1}
                  </span>
                  <span {...stylex.props(s.stepText)}>{step.caption}</span>
                  {!reduced && (
                    <span
                      key={index === active ? `run-${active}` : `idle-${index}`}
                      aria-hidden="true"
                      style={{
                        animationPlayState: playing && !manual ? "running" : "paused",
                        "--ms": `${"ms" in step ? step.ms : 0}ms`,
                      }}
                      {...stylex.props(s.bar, index === active && barRun.run)}
                    />
                  )}
                </button>
              </li>
            ))}
          </ol>
          <p {...stylex.props(s.summary)}>
            {!shared
              ? "Live demo unavailable. Showing a preview."
              : manual
                ? "You’re in control. Choose a step to resume, or leave the demo idle for 90 seconds."
                : def.summary}
            {shared &&
              reduced &&
              ` Showing the end of the final step (${finalChapter}); choose a step to jump to its result.`}
          </p>
        </div>
      </figcaption>
    </figure>
  )
}
