import * as stylex from "@stylexjs/stylex"
import type { ComponentChildren } from "preact"
import { useState } from "preact/hooks"
import corner from "./assets/mark-corner.png"
import flag from "./assets/mark-flag.png"
import sparkle from "./assets/mark-sparkle.png"
import stripesMark from "./assets/mark-stripes.png"
import { Demo } from "./Demo"
import { DEMOS } from "./demos"
import { bp, color, type } from "./tokens.stylex"
import {
  BeamCanvas,
  Cat,
  Field,
  Stripes,
  links,
  openCodeVersion,
  releaseVersion,
  srOnly,
  t,
  useBeamKit,
} from "./ui"

/* Scroll-driven transitions: elements marked data-reveal are animated by scroll.css
   (animation-timeline: view()); where that is unsupported, motion.ts writes --p (0..1
   section entry progress). Every rule falls back to the finished state, so reduced
   motion and no-JS read complete. */
const P = "var(--p, 1)"
const fx = stylex.create({
  growX: { transform: `scaleX(${P})`, transformOrigin: "left center" },
})

const s = stylex.create({
  section: {
    position: "relative",
    isolation: "isolate",
    overflow: "clip",
    backgroundColor: color.paper,
    color: color.ink,
    paddingInline: "clamp(18px, 4vw, 64px)",
    paddingBlockStart: "clamp(52px, 6vw, 96px)",
    paddingBlockEnd: "clamp(48px, 6vw, 96px)",
  },
  inner: {
    position: "relative",
    zIndex: 3,
    maxWidth: 1360,
    marginInline: "auto",
  },
  /* Seam: an ink rule with signal stripes that prints across as the section enters. */
  seam: {
    position: "absolute",
    zIndex: 3,
    top: 0,
    left: 0,
    right: 0,
    height: "clamp(14px, 1.4vw, 22px)",
    pointerEvents: "none",
    display: "grid",
    gridTemplateRows: "1fr auto",
    gap: 3,
  },
  seamInk: {
    backgroundColor: color.ink,
    clipPath: `polygon(0 0, calc(${P} * 100% + 2vw) 0, calc(${P} * 100%) 100%, 0 100%)`,
  },
  seamSignal: {
    height: 4,
    backgroundImage:
      "linear-gradient(90deg, #F81497 0 22%, transparent 22% 24%, #19EBF1 24% 40%, transparent 40%)",
    transform: `scaleX(${P})`,
    transformOrigin: "left center",
  },
  seamOnInk: { backgroundColor: color.peri },
  h2: {
    fontSize: "clamp(44px, 6.6vw, 96px)",
    color: color.ink,
    transform: "rotate(-2deg)",
    transformOrigin: "left bottom",
  },
  h2Wrap: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-end",
    columnGap: "clamp(12px, 1.6vw, 24px)",
    rowGap: 8,
  },
  h2Stripes: { fontSize: "clamp(9px, 1vw, 14px)", marginBlockEnd: "0.8em", flex: "none" },
  lead: {
    fontSize: "clamp(18px, 1.45vw, 22px)",
    lineHeight: 1.5,
    fontWeight: 500,
    maxWidth: "40ch",
    textWrap: "pretty",
  },
  body: { fontSize: "clamp(16px, 1.15vw, 18px)", lineHeight: 1.6, maxWidth: "62ch" },
  code: {
    fontFamily: type.mono,
    fontSize: "0.88em",
    fontStyle: "normal",
    backgroundColor: color.ink,
    color: color.paper,
    paddingInline: "0.4em",
    paddingBlock: "0.08em",
    whiteSpace: "nowrap",
  },
  strong: { fontWeight: 750 },
  dots: {
    width: "100%",
    height: "100%",
    backgroundImage: "radial-gradient(circle, #A3A5F9 0 34%, transparent 39%)",
    backgroundSize: "9px 9px",
  },
  dotsFade: {
    maskImage: "linear-gradient(35deg, #000 15%, transparent 70%)",
    WebkitMaskImage: "linear-gradient(35deg, #000 15%, transparent 70%)",
  },
})

function Seam({ onInk = false }: { onInk?: boolean }) {
  return (
    <div aria-hidden="true" {...stylex.props(s.seam)}>
      <div data-reveal="clip" {...stylex.props(s.seamInk, onInk && s.seamOnInk)} />
      <div data-reveal="grow" {...stylex.props(s.seamSignal)} />
    </div>
  )
}

function Heading({ id, children }: { id: string; children: ComponentChildren }) {
  return (
    <div {...stylex.props(s.h2Wrap)}>
      <h2 id={id} tabIndex={-1} {...stylex.props(t.display, s.h2)}>
        {children}
      </h2>
      <Stripes sx={s.h2Stripes} />
    </div>
  )
}

const Code = ({ children }: { children: string }) => (
  <code {...stylex.props(s.code)}>{children}</code>
)

/* ================================================================== */
/* The loop: how the four parts fit together                           */
/* ================================================================== */
const lp = stylex.create({
  top: {
    display: "grid",
    gridTemplateColumns: { default: "minmax(0,1fr)", [bp.panels]: "minmax(0,1fr) minmax(0,1fr)" },
    gap: { default: 24, [bp.panels]: "4vw" },
    alignItems: "center",
  },
  topCopy: {
    display: "grid",
    gap: 16,
    borderInlineStart: { default: "none", [bp.panels]: "3px solid #13095E" },
    paddingInlineStart: { default: 0, [bp.panels]: "2vw" },
  },
  track: {
    position: "relative",
    display: "grid",
    gridTemplateColumns: { default: "1fr", [bp.panels]: "repeat(4, 1fr)" },
    columnGap: "5vw",
    rowGap: 46,
    marginBlockStart: "clamp(48px, 6vw, 96px)",
  },
  station: { position: "relative", display: "grid", alignContent: "start", gap: 10 },
  plate: {
    position: "relative",
    display: "grid",
    alignContent: "end",
    minHeight: "clamp(104px, 9vw, 140px)",
    paddingInline: "clamp(16px, 1.5vw, 24px)",
    paddingBlock: "clamp(12px, 1vw, 16px)",
    color: color.paper,
  },
  plateBg: {
    position: "absolute",
    inset: 0,
    zIndex: -1,
    backgroundColor: color.ink,
    transform: "skewX(-8deg)",
    boxShadow: "6px 8px 0 #A3A5F9",
  },
  plateYou: { backgroundColor: color.magenta, boxShadow: "6px 8px 0 #13095E" },
  name: { fontSize: "clamp(27px, 3.2vw, 50px)", textTransform: "none" },
  verb: {
    fontFamily: type.face,
    fontStretch: "75%",
    fontStyle: "italic",
    fontWeight: 800,
    textTransform: "uppercase",
    letterSpacing: "0.03em",
    fontSize: "clamp(14px, 1.05vw, 16px)",
    color: color.cyan,
  },
  verbYou: { color: color.paper },
  detail: { fontSize: "clamp(15px, 1.05vw, 17px)", lineHeight: 1.5, paddingInlineEnd: "1vw" },
  /* connectors between stations */
  link: {
    position: "absolute",
    display: "flex",
    alignItems: "center",
    pointerEvents: "none",
    top: { default: "auto", [bp.panels]: "clamp(44px, 4vw, 62px)" },
    bottom: { default: -40, [bp.panels]: "auto" },
    left: { default: 22, [bp.panels]: "calc(100% + 0.6vw)" },
    width: { default: 34, [bp.panels]: "3.8vw" },
    height: { default: 34, [bp.panels]: 14 },
    transform: { default: "rotate(90deg)", [bp.panels]: "none" },
  },
  shaft: { flex: 1, height: 6, backgroundColor: color.ink },
  head: {
    width: 14,
    height: 14,
    backgroundColor: color.ink,
    clipPath: "polygon(0 0, 100% 50%, 0 100%)",
  },
  /* the return lane */
  back: {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    alignItems: "center",
    gap: 0,
    marginBlockStart: "clamp(40px, 4vw, 64px)",
  },
  backHead: {
    width: 18,
    height: 22,
    backgroundColor: color.magenta,
    clipPath: "polygon(100% 0, 0 50%, 100% 100%)",
  },
  backShaft: { height: 6, backgroundColor: color.magenta },
  backText: {
    marginBlockStart: 14,
    fontSize: "clamp(16px, 1.2vw, 19px)",
    lineHeight: 1.55,
    maxWidth: "72ch",
  },
  /* Task inspection panels */
  observers: {
    display: "grid",
    gridTemplateColumns: { default: "1fr", [bp.panels]: "repeat(3, minmax(0, 1fr))" },
    gap: { default: 18, [bp.mid]: "3vw" },
    marginBlockStart: "clamp(40px, 5vw, 72px)",
  },
  observer: {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    gap: "clamp(12px, 1.4vw, 20px)",
    alignItems: "center",
    paddingBlock: "clamp(14px, 1.4vw, 20px)",
    paddingInline: "clamp(14px, 1.6vw, 24px)",
    backgroundColor: "rgba(163,165,249,0.26)",
    borderBlockStart: "3px solid #13095E",
  },
  obsMark: { height: "clamp(34px, 3vw, 46px)", width: "auto", imageRendering: "pixelated" },
  obsName: { fontSize: "clamp(26px, 2.2vw, 34px)", textTransform: "none" },
  obsText: { fontSize: "clamp(15px, 1.05vw, 17px)", lineHeight: 1.45 },
  cat: {
    left: { default: "-16vw", [bp.panels]: "-4vw" },
    bottom: { default: "-6vw", [bp.panels]: "-3vw" },
    width: { default: "44vw", [bp.panels]: "15vw" },
    height: { default: "42vw", [bp.panels]: "14.4vw" },
  },
  field: { left: 0, bottom: 0, width: "40vw", height: "26vw" },
  /* Leave the peeking cat its own band so it never sits under copy. */
  section: { paddingBlockEnd: { default: "min(40vw,220px)", [bp.panels]: "13vw" } },
})

const stations = [
  {
    name: "You",
    verb: "Requirements",
    detail: "You define the change and its acceptance criteria.",
    you: true,
  },
  {
    name: "Architect",
    verb: "Planning",
    detail: "Clarifies requirements and defines tasks, dependencies, and checks.",
    you: false,
  },
  {
    name: "Scheduler",
    verb: "Dispatch",
    detail: "Starts each task when its dependencies are satisfied.",
    you: false,
  },
  {
    name: "Worker",
    verb: "Implementation",
    detail: "Edits code in an OpenCode session and submits the result for verification.",
    you: false,
  },
] as const

export function Loop() {
  const kit = useBeamKit("loop", 1, 12)
  return (
    <section
      ref={kit.section}
      id="loop"
      aria-labelledby="loop-title"
      {...stylex.props(s.section, lp.section)}
    >
      <Seam />
      <Field kit={kit} sx={lp.field} amp={6}>
        <div {...stylex.props(s.dots, s.dotsFade)} />
      </Field>
      <Cat kit={kit} sx={lp.cat} />
      <BeamCanvas kit={kit} />
      <div {...stylex.props(s.inner)}>
        <div {...stylex.props(lp.top)}>
          <Heading id="loop-title">Task execution</Heading>
          <div {...stylex.props(lp.topCopy)}>
            <p {...stylex.props(s.lead)}>
              Architect creates a dependency graph. The scheduler runs independent tasks in
              parallel.
            </p>
            <p {...stylex.props(s.body)}>
              Each worker runs in an{" "}
              <a href={links.opencode} {...stylex.props(t.inkLink)}>
                OpenCode
              </a>{" "}
              session.{" "}
              <a href={links.xstate} {...stylex.props(t.inkLink)}>
                XState
              </a>{" "}
              state machines track dispatch, verification, retries, and integration.
            </p>
          </div>
        </div>

        <ol aria-label="How a request moves" {...stylex.props(lp.track)}>
          {stations.map((st, i) => (
            <li key={st.name} {...stylex.props(lp.station)}>
              <div {...stylex.props(lp.plate)}>
                <span aria-hidden="true" {...stylex.props(lp.plateBg, st.you && lp.plateYou)} />
                <span {...stylex.props(lp.verb, st.you && lp.verbYou)}>{st.verb}</span>
                <h3 {...stylex.props(t.display, lp.name)}>{st.name}</h3>
              </div>
              <p {...stylex.props(lp.detail)}>{st.detail}</p>
              {i < stations.length - 1 && (
                <span aria-hidden="true" {...stylex.props(lp.link)}>
                  <span data-reveal="grow" {...stylex.props(lp.shaft, fx.growX)} />
                  <span {...stylex.props(lp.head)} />
                </span>
              )}
            </li>
          ))}
        </ol>

        <div aria-hidden="true" {...stylex.props(lp.back)}>
          <span {...stylex.props(lp.backHead)} />
          <span data-reveal="grow" {...stylex.props(lp.backShaft, fx.growX)} />
        </div>
        <p {...stylex.props(lp.backText)}>
          <strong {...stylex.props(s.strong)}>Accepted</strong> means the task passed its required
          checks. <strong {...stylex.props(s.strong)}>Integrated</strong> means the change landed on
          its target branch.
        </p>

        <div {...stylex.props(lp.observers)}>
          <a href="#radar" {...stylex.props(lp.observer, t.inkLink)}>
            <img src={corner} alt="" {...stylex.props(lp.obsMark)} />
            <span>
              <span {...stylex.props(t.display, lp.obsName)}>Radar</span>
              <span {...stylex.props(lp.obsText)}>
                {" "}
                shows which workers are active and which need input.
              </span>
            </span>
          </a>
          <a href="#trajectory" {...stylex.props(lp.observer, t.inkLink)}>
            <img src={stripesMark} alt="" {...stylex.props(lp.obsMark)} />
            <span>
              <span {...stylex.props(t.display, lp.obsName)}>Trajectory</span>
              <span {...stylex.props(lp.obsText)}>
                {" "}
                traces what happened before a failed check and what changed on retry.
              </span>
            </span>
          </a>
          <a href="#changes" {...stylex.props(lp.observer, t.inkLink)}>
            <img src={sparkle} alt="" {...stylex.props(lp.obsMark)} />
            <span>
              <span {...stylex.props(t.display, lp.obsName)}>Semantics</span>
              <span {...stylex.props(lp.obsText)}>
                {" "}
                compares function signatures and maps direct callers.
              </span>
            </span>
          </a>
        </div>
      </div>
    </section>
  )
}

/* ================================================================== */
/* Feature spreads                                                      */
/* ================================================================== */
const pt = stylex.create({
  grid: {
    display: "grid",
    gap: "clamp(32px, 4vw, 60px)",
    marginBlockStart: "clamp(40px, 5vw, 80px)",
  },
  spread: {
    display: "grid",
    gridTemplateColumns: { default: "minmax(0,1fr)", [bp.panels]: "minmax(0,1fr) minmax(0,1fr)" },
    alignItems: "start",
    gap: { default: 28, [bp.panels]: "6vw" },
    paddingBlockStart: 28,
    borderBlockStart: "3px solid #13095E",
  },
  copy: { display: "grid", gap: 18, minWidth: 0 },
  panel: { paddingBlockStart: 28, borderBlockStart: "3px solid #13095E", minWidth: 0 },
  nameRow: { display: "flex", alignItems: "flex-end", gap: 14 },
  mark: {
    height: "clamp(36px, 3.4vw, 54px)",
    width: "auto",
    imageRendering: "pixelated",
    flex: "none",
  },
  name: { fontSize: "clamp(46px, 5.4vw, 84px)", textTransform: "none" },
  deck: {
    fontFamily: type.face,
    fontStretch: "88%",
    fontWeight: 800,
    fontSize: "clamp(22px, 2vw, 30px)",
    lineHeight: 1.15,
    maxWidth: "26ch",
    textWrap: "balance",
  },
  rule2: { height: 5, width: "clamp(56px, 6vw, 96px)" },
  ruleM: { backgroundColor: color.magenta },
  ruleC: { backgroundColor: color.cyan },
  /* Architect clarification example */
  quote: {
    position: "relative",
    marginBlockStart: 8,
    paddingBlock: "clamp(18px, 1.6vw, 26px)",
    paddingInline: "clamp(18px, 2vw, 32px)",
    backgroundColor: color.ink,
    color: color.paper,
    fontFamily: type.face,
    fontStretch: "92%",
    fontStyle: "italic",
    fontWeight: 600,
    fontSize: "clamp(19px, 1.6vw, 24px)",
    lineHeight: 1.4,
    maxWidth: "40ch",
    display: "grid",
    gap: 18,
    alignContent: "start",
    boxShadow: "8px 10px 0 #F81497",
  },
  quoteCite: {
    display: "block",
    marginBlockEnd: 4,
    fontStyle: "normal",
    fontWeight: 700,
    fontStretch: "75%",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    fontSize: 14,
    color: color.cyan,
  },
  /* Scheduler: the real task-state filters */
  states: { display: "flex", flexWrap: "wrap", gap: 8 },
  state: {
    fontFamily: type.face,
    fontStretch: "75%",
    fontStyle: "italic",
    fontWeight: 800,
    textTransform: "uppercase",
    letterSpacing: "0.03em",
    fontSize: 15,
    paddingInline: 10,
    paddingBlock: 4,
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: color.ink,
  },
  stateLive: { backgroundColor: color.ink, color: color.paper },
  stateDone: { backgroundColor: color.cyan },
  stateBad: { backgroundColor: color.magenta, color: color.paper, borderColor: color.magenta },
  /* Radar: fields and scopes as a spec table */
  spec: {
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    columnGap: 18,
    rowGap: 0,
    fontSize: "clamp(15px, 1.05vw, 17px)",
  },
  specTerm: {
    fontFamily: type.face,
    fontStretch: "75%",
    fontStyle: "italic",
    fontWeight: 800,
    textTransform: "uppercase",
    letterSpacing: "0.03em",
    paddingBlock: 9,
    borderBlockEnd: "2px solid #A3A5F9",
  },
  specDef: { paddingBlock: 9, borderBlockEnd: "2px solid #A3A5F9", lineHeight: 1.45 },
  /* Trajectory: task -> attempts -> checks */
  tree: { display: "grid", gap: 10, fontSize: "clamp(15px, 1.05vw, 17px)" },
  treeRow: { display: "grid", gridTemplateColumns: "auto 1fr", gap: 14, alignItems: "baseline" },
  treeKey: {
    fontFamily: type.face,
    fontStretch: "75%",
    fontStyle: "italic",
    fontWeight: 900,
    textTransform: "uppercase",
    fontSize: 15,
    minWidth: "6.5em",
    paddingInline: 8,
    paddingBlock: 3,
    backgroundColor: color.peri,
    color: color.ink,
  },
  indent1: { marginInlineStart: "1.5em" },
  indent2: { marginInlineStart: "3em" },
  cat: {
    left: { default: "-14vw", [bp.panels]: "-3.6vw" },
    top: { default: "auto", [bp.panels]: "46%" },
    bottom: { default: "-4vw", [bp.panels]: "auto" },
    width: { default: "36vw", [bp.panels]: "10.5vw" },
    height: { default: "34vw", [bp.panels]: "10vw" },
  },
  field: { right: 0, top: 0, width: "34vw", height: "22vw" },
  section: {
    paddingBlockEnd: { default: "min(33vw,190px)", [bp.panels]: "clamp(48px, 6vw, 96px)" },
  },
  dotsTR: {
    maskImage: "linear-gradient(215deg, #000 10%, transparent 65%)",
    WebkitMaskImage: "linear-gradient(215deg, #000 10%, transparent 65%)",
  },
})

export function Parts() {
  const kit = useBeamKit("parts", 1, 10)
  return (
    <section
      ref={kit.section}
      id="parts"
      aria-labelledby="parts-title"
      {...stylex.props(s.section, pt.section)}
    >
      <Seam />
      <Field kit={kit} sx={pt.field} amp={6}>
        <div {...stylex.props(s.dots, pt.dotsTR)} />
      </Field>
      <Cat kit={kit} sx={pt.cat} />
      <BeamCanvas kit={kit} />
      <div {...stylex.props(s.inner)}>
        <Heading id="parts-title">OpenCode panels</Heading>
        <p {...stylex.props(s.body)}>
          These demos run the Rune panels in WebAssembly with sample data. The most visible panel
          plays automatically. Click or tap to take control. Playback resumes after 90 seconds of
          inactivity.
        </p>

        <div {...stylex.props(pt.grid)}>
          <article id="architect" aria-labelledby="architect-title" {...stylex.props(pt.spread)}>
            <div {...stylex.props(pt.copy)}>
              <div {...stylex.props(pt.nameRow)}>
                <img src={sparkle} alt="" {...stylex.props(pt.mark)} />
                <h3 id="architect-title" tabIndex={-1} {...stylex.props(t.display, pt.name)}>
                  Architect
                </h3>
              </div>
              <p {...stylex.props(pt.deck)}>What Architect asks you</p>
              <span aria-hidden="true" {...stylex.props(pt.rule2, pt.ruleM)} />
              <p {...stylex.props(s.body)}>
                Architect reads the relevant code, tests, and earlier decisions. It answers
                technical questions from that research and chooses implementation details that fit
                the project.
              </p>
              <p {...stylex.props(s.body)}>
                If the research leaves a choice about behavior, design, or scope, Architect uses
                OpenCode’s <Code>question</Code> tool. It groups related questions and explains what
                each option would change.
              </p>
              <p {...stylex.props(s.body)}>
                When the direction is still open, Architect can offer a brainstorming session. A
                clear request can go straight to a task.
              </p>
            </div>
            <div {...stylex.props(pt.quote)}>
              <p>
                <strong {...stylex.props(pt.quoteCite)}>Dashboard layout</strong>The Tasks and
                Agents tabs looked like they controlled the whole Dashboard.
              </p>
              <p>
                <strong {...stylex.props(pt.quoteCite)}>What the code shows</strong>Switching tabs
                changes one pane. Radar stays visible and the selected project stays the same.
              </p>
              <p>
                <strong {...stylex.props(pt.quoteCite)}>Design choice</strong>Should the tabs sit in
                the Dashboard toolbar or above the pane they control?
              </p>
              <p>
                <strong {...stylex.props(pt.quoteCite)}>Decision</strong>Place the tabs above their
                pane. Keep the project selector in the toolbar.
              </p>
            </div>
          </article>

          <article id="scheduler" aria-labelledby="scheduler-title" {...stylex.props(pt.panel)}>
            <Demo def={DEMOS.tasks} label="Live demo of the Tasks panel">
              <div {...stylex.props(pt.copy)}>
                <div {...stylex.props(pt.nameRow)}>
                  <img src={flag} alt="" {...stylex.props(pt.mark)} />
                  <h3 id="scheduler-title" tabIndex={-1} {...stylex.props(t.display, pt.name)}>
                    Scheduler
                  </h3>
                </div>
                <p {...stylex.props(pt.deck)}>Git worktrees and shared checkouts</p>
                <span aria-hidden="true" {...stylex.props(pt.rule2, pt.ruleC)} />
                <p {...stylex.props(s.body)}>
                  Isolated tasks run in parallel in separate Git worktrees, even when they edit the
                  same files. Shared tasks run sequentially in one checkout. Dependent pull requests
                  use <Code>gh stack</Code>.
                </p>
                <p {...stylex.props(s.body)}>
                  The Tasks panel shows dependencies, attempts, worker sessions, and linked pull
                  requests.
                </p>
                <ul aria-label="Task state filters" {...stylex.props(pt.states)}>
                  <li {...stylex.props(pt.state)}>Open</li>
                  <li {...stylex.props(pt.state)}>Queued</li>
                  <li {...stylex.props(pt.state, pt.stateLive)}>Running</li>
                  <li {...stylex.props(pt.state)}>Blocked / waiting</li>
                  <li {...stylex.props(pt.state)}>Paused</li>
                  <li {...stylex.props(pt.state, pt.stateDone)}>Completed</li>
                  <li {...stylex.props(pt.state, pt.stateDone)}>Accepted</li>
                  <li {...stylex.props(pt.state, pt.stateDone)}>Integrated</li>
                  <li {...stylex.props(pt.state, pt.stateBad)}>Failed / exhausted</li>
                  <li {...stylex.props(pt.state)}>Cancelled</li>
                  <li {...stylex.props(pt.state)}>All</li>
                </ul>
              </div>
            </Demo>
          </article>

          <article id="radar" aria-labelledby="radar-title" {...stylex.props(pt.panel)}>
            <Demo def={DEMOS.radar} label="Live demo of the Radar panel" flip>
              <div {...stylex.props(pt.copy)}>
                <div {...stylex.props(pt.nameRow)}>
                  <img src={corner} alt="" {...stylex.props(pt.mark)} />
                  <h3 id="radar-title" tabIndex={-1} {...stylex.props(t.display, pt.name)}>
                    Radar
                  </h3>
                </div>
                <p {...stylex.props(pt.deck)}>Live session activity</p>
                <span aria-hidden="true" {...stylex.props(pt.rule2, pt.ruleC)} />
                <p {...stylex.props(s.body)}>
                  Radar shows activity for a session or project. Developer mode exposes XState
                  transitions in a local browser.
                </p>
                <dl {...stylex.props(pt.spec)}>
                  <dt {...stylex.props(pt.specTerm)}>Monitor</dt>
                  <dd {...stylex.props(pt.specDef)}>
                    Live worker sessions, assigned models, in-flight tool calls, held questions, and
                    elapsed time
                  </dd>
                  <dt {...stylex.props(pt.specTerm)}>Map</dt>
                  <dd {...stylex.props(pt.specDef)}>
                    Session hierarchy, workers, and queued or blocked tasks
                  </dd>
                  <dt {...stylex.props(pt.specTerm)}>Flow</dt>
                  <dd {...stylex.props(pt.specDef)}>
                    Connections between sessions, models, tools, and services
                  </dd>
                </dl>
              </div>
            </Demo>
          </article>

          <article id="trajectory" aria-labelledby="trajectory-title" {...stylex.props(pt.panel)}>
            <Demo def={DEMOS.trajectory} label="Live demo of the Trajectory panel">
              <div {...stylex.props(pt.copy)}>
                <div {...stylex.props(pt.nameRow)}>
                  <img src={stripesMark} alt="" {...stylex.props(pt.mark)} />
                  <h3 id="trajectory-title" tabIndex={-1} {...stylex.props(t.display, pt.name)}>
                    Trajectory
                  </h3>
                </div>
                <p {...stylex.props(pt.deck)}>Timeline and event log</p>
                <span aria-hidden="true" {...stylex.props(pt.rule2, pt.ruleM)} />
                <p {...stylex.props(s.body)}>
                  Each bar represents a task attempt. The rows beneath it line up tool calls and
                  verification checks by time.
                </p>
                <ul aria-label="What a trajectory holds" {...stylex.props(pt.tree)}>
                  <li {...stylex.props(pt.treeRow)}>
                    <span {...stylex.props(pt.treeKey)}>Zoom</span>
                    <span>Separate overlapping calls or fit the whole run in view.</span>
                  </li>
                  <li {...stylex.props(pt.treeRow, pt.indent1)}>
                    <span {...stylex.props(pt.treeKey)}>Events</span>
                    <span>Filter the log by tool calls, checks, or errors.</span>
                  </li>
                  <li {...stylex.props(pt.treeRow, pt.indent2)}>
                    <span {...stylex.props(pt.treeKey)}>Details</span>
                    <span>Select a marker to inspect the recorded event.</span>
                  </li>
                  <li {...stylex.props(pt.treeRow, pt.indent2)}>
                    <span {...stylex.props(pt.treeKey)}>Usage</span>
                    <span>Compare models and token counts across attempts.</span>
                  </li>
                </ul>
              </div>
            </Demo>
          </article>
          <article id="changes" aria-labelledby="changes-title" {...stylex.props(pt.panel)}>
            <Demo def={DEMOS.review} label="Live demo of Semantics" flip>
              <div {...stylex.props(pt.copy)}>
                <div {...stylex.props(pt.nameRow)}>
                  <img src={sparkle} alt="" {...stylex.props(pt.mark)} />
                  <h3 id="changes-title" tabIndex={-1} {...stylex.props(t.display, pt.name)}>
                    Semantics
                  </h3>
                </div>
                <p {...stylex.props(pt.deck)}>Function signatures and direct callers</p>
                <span aria-hidden="true" {...stylex.props(pt.rule2, pt.ruleC)} />
                <p {...stylex.props(s.body)}>
                  LAZERS compares the task’s base and head commits. Tree-sitter parses up to 64
                  changed files. LAZERS classifies declaration changes and resolves direct calls in
                  JavaScript, TypeScript and Rust.
                </p>
                <p {...stylex.props(s.body)}>
                  Difftastic identifies edits within function signatures. Red highlights removed
                  tokens and green highlights additions.
                </p>
                <p {...stylex.props(s.body)}>
                  In v0.4.5, the panel is called Changes. File links open the current checkout. Open
                  session diff shows the active session’s changes.
                </p>
              </div>
            </Demo>
          </article>
        </div>
      </div>
    </section>
  )
}

/* Verification and agents (+ Models)                                        */
/* ================================================================== */
const ck = stylex.create({
  section: {
    backgroundColor: color.ink,
    color: color.paper,
    paddingBlockEnd: { default: "min(30vw,180px)", [bp.panels]: "clamp(48px, 6vw, 96px)" },
  },
  h2: { color: color.paper },
  grid: {
    display: "grid",
    gridTemplateColumns: { default: "minmax(0,1fr)", [bp.panels]: "minmax(0,1fr) minmax(0,1fr)" },
    gap: { default: 28, [bp.panels]: "5vw" },
    marginBlockStart: "clamp(32px, 4vw, 64px)",
  },
  statement: {
    fontFamily: type.face,
    fontStretch: "70%",
    fontStyle: "italic",
    fontWeight: 900,
    textTransform: "uppercase",
    fontSize: "clamp(38px, 4.6vw, 72px)",
    lineHeight: 0.95,
    color: color.cyan,
    maxWidth: "12ch",
    textWrap: "balance",
  },
  copy: { display: "grid", gap: 14, color: color.periSoft },
  info: { display: "grid", gap: 16 },
  side: {
    marginBlockStart: 32,
    display: "grid",
    alignContent: "start",
    gap: 16,
    paddingBlockStart: 20,
    borderBlockStart: "3px solid #A3A5F9",
  },
  sideName: { fontSize: "clamp(40px, 4vw, 60px)", textTransform: "none", color: color.paper },
  sideBody: { color: color.periSoft },
  levels: { display: "grid", gap: 0 },
  level: {
    display: "flex",
    justifyContent: "space-between",
    gap: 12,
    paddingBlock: 9,
    borderBlockEnd: "2px solid rgba(163,165,249,0.4)",
    fontSize: 16,
  },
  levelKey: {
    fontFamily: type.face,
    fontStretch: "75%",
    fontStyle: "italic",
    fontWeight: 800,
    textTransform: "uppercase",
    letterSpacing: "0.03em",
    color: color.paper,
  },
  noteLink: { color: color.cyan, textDecorationColor: color.magenta },
  cat: {
    left: { default: "auto", [bp.panels]: "auto" },
    right: { default: "-10vw", [bp.panels]: "-1.4vw" },
    bottom: { default: "-5vw", [bp.panels]: "-2vw" },
    width: { default: "34vw", [bp.panels]: "9vw" },
    height: { default: "32vw", [bp.panels]: "8.6vw" },
  },
})

export function Checked() {
  const kit = useBeamKit("checked", 1, 8)
  return (
    <section
      ref={kit.section}
      id="checked"
      aria-labelledby="checked-title"
      {...stylex.props(s.section, ck.section)}
    >
      <Seam onInk />
      <Cat kit={kit} sx={ck.cat} />
      <BeamCanvas kit={kit} />
      <div {...stylex.props(s.inner)}>
        <div {...stylex.props(s.h2Wrap)}>
          <h2 id="checked-title" tabIndex={-1} {...stylex.props(t.display, s.h2, ck.h2)}>
            Verification and agents
          </h2>
          <Stripes sx={s.h2Stripes} />
        </div>
        <div {...stylex.props(ck.grid)}>
          <p {...stylex.props(ck.statement)}>Project checks</p>
          <div {...stylex.props(ck.copy)}>
            <p {...stylex.props(s.lead)}>
              LAZERS runs the project’s verification commands after each worker finishes. Trajectory
              records the results.
            </p>
            <p {...stylex.props(s.body)}>
              <a href={links.fallow} {...stylex.props(ck.noteLink)}>
                Fallow
              </a>{" "}
              checks for dead code, duplication, and complexity. PR Watch tracks CI checks, review
              feedback, and merge status.
            </p>
          </div>
        </div>
        <aside id="agents" aria-labelledby="models-title" {...stylex.props(ck.side)}>
          <Demo def={DEMOS.models} label="Live demo of the Agents panel" tone="ink">
            <div {...stylex.props(ck.info)}>
              <h3 id="models-title" {...stylex.props(t.display, ck.sideName)}>
                Agents
              </h3>
              <p {...stylex.props(s.body, ck.sideBody)}>
                Assignments lists the provider, model, and reasoning effort for each role. Project
                settings override global defaults.
              </p>
              <ul aria-label="Agent roles" {...stylex.props(ck.levels)}>
                {[
                  ["Architect", "Plans the work and reviews results"],
                  ["Implementor", "Makes the requested changes"],
                  ["Auditor", "Reviews the implementation"],
                  ["Verifier", "Checks the work against the requirements"],
                ].map(([role, detail]) => (
                  <li key={role} {...stylex.props(ck.level)}>
                    <span {...stylex.props(ck.levelKey)}>{role}</span>
                    <span>{detail}</span>
                  </li>
                ))}
              </ul>
              <p {...stylex.props(s.body, ck.sideBody)}>
                The Compare view calculates cost per accepted task from token usage across all
                attempts and model prices from sources such as{" "}
                <a href={links.openrouter} {...stylex.props(ck.noteLink)}>
                  OpenRouter
                </a>
                .
              </p>
            </div>
          </Demo>
        </aside>
      </div>
    </section>
  )
}

/* ================================================================== */
/* Install: the back cover                                             */
/* ================================================================== */
const INSTALL_SH = `opencode plugin add opencode-lazers@${releaseVersion}`

const in_ = stylex.create({
  top: {
    display: "grid",
    gridTemplateColumns: { default: "1fr", [bp.panels]: "1fr auto" },
    alignItems: "end",
    gap: 20,
  },
  facts: {
    display: "flex",
    flexWrap: "wrap",
    gap: 10,
    justifyContent: { default: "flex-start", [bp.panels]: "flex-end" },
  },
  fact: {
    fontFamily: type.face,
    fontStretch: "75%",
    fontStyle: "italic",
    fontWeight: 800,
    textTransform: "uppercase",
    letterSpacing: "0.03em",
    fontSize: 15,
    paddingInline: 10,
    paddingBlock: 5,
    backgroundColor: color.ink,
    color: color.paper,
  },
  steps: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [bp.panels]: "minmax(0, 7fr) minmax(0, 5fr)",
    },
    columnGap: "4vw",
    rowGap: 40,
    marginBlockStart: "clamp(36px, 4vw, 64px)",
    counterReset: "step",
  },
  step: { display: "grid", alignContent: "start", gap: 14, minWidth: 0 },
  stepWide: { gridRow: { default: "auto", [bp.panels]: "span 2" } },
  stepHead: { display: "flex", alignItems: "baseline", gap: 14 },
  stepNum: {
    fontFamily: type.face,
    fontStretch: "110%",
    fontStyle: "italic",
    fontWeight: 900,
    fontSize: "clamp(30px, 2.6vw, 40px)",
    lineHeight: 1,
    color: color.magenta,
    flex: "none",
  },
  stepTitle: {
    fontFamily: type.face,
    fontStretch: "80%",
    fontWeight: 800,
    fontSize: "clamp(22px, 1.8vw, 28px)",
    lineHeight: 1.15,
  },
  block: { position: "relative", minWidth: 0 },
  pre: {
    margin: 0,
    overflowX: "auto",
    /* Narrow: wrap long lines instead of hiding them behind a scroll; copy still gives the
       original text. From 640px the block scrolls sideways instead. */
    whiteSpace: { default: "pre-wrap", [bp.mid]: "pre" },
    overflowWrap: { default: "anywhere", [bp.mid]: "normal" },
    backgroundColor: color.ink,
    color: color.paper,
    fontFamily: type.mono,
    fontSize: "clamp(13px, 0.95vw, 15px)",
    lineHeight: 1.65,
    paddingInline: "clamp(16px, 1.6vw, 24px)",
    paddingBlockStart: 52,
    paddingBlockEnd: 20,
    boxShadow: "8px 10px 0 #A3A5F9",
    tabSize: 2,
    scrollbarColor: "#A3A5F9 #13095E",
  },
  copy: {
    position: "absolute",
    top: 10,
    right: 10,
    zIndex: 1,
    minHeight: 44,
    minWidth: 92,
    paddingInline: 14,
    borderWidth: 0,
    cursor: "pointer",
    fontFamily: type.face,
    fontStretch: "75%",
    fontStyle: "italic",
    fontWeight: 800,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    fontSize: 15,
    color: color.ink,
    backgroundColor: { default: color.cyan, ":hover": color.paper },
  },
  copied: { backgroundColor: color.magenta, color: color.paper },
  note: { fontSize: "clamp(15px, 1.05vw, 17px)", lineHeight: 1.55, maxWidth: "60ch" },
  links: {
    display: "flex",
    flexWrap: "wrap",
    gap: "14px 28px",
    marginBlockStart: "clamp(40px, 4vw, 64px)",
    paddingBlockStart: 20,
    borderBlockStart: "3px solid #13095E",
  },
  bigLink: {
    fontFamily: type.face,
    fontStretch: "72%",
    fontStyle: "italic",
    fontWeight: 900,
    textTransform: "uppercase",
    fontSize: "clamp(24px, 2.2vw, 34px)",
    lineHeight: 1.1,
    minHeight: 44,
    display: "inline-flex",
    alignItems: "center",
  },
  cat: {
    left: { default: "-18vw", [bp.panels]: "-5vw" },
    bottom: { default: "-8vw", [bp.panels]: "-4vw" },
    width: { default: "56vw", [bp.panels]: "18vw" },
    height: { default: "54vw", [bp.panels]: "17.3vw" },
  },
  field: { left: 0, bottom: 0, width: "46vw", height: "30vw" },
  section: {
    paddingBlockEnd: { default: "min(52vw,280px)", [bp.panels]: "clamp(120px, 14vw, 220px)" },
  },
})

function CodeBlock({ code, label }: { code: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle")
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setState("copied")
    } catch {
      setState("failed")
    }
    window.setTimeout(() => setState("idle"), 2200)
  }
  return (
    <div {...stylex.props(in_.block)}>
      <button
        type="button"
        onClick={copy}
        aria-label={`Copy ${label}`}
        {...stylex.props(in_.copy, state === "copied" && in_.copied)}
      >
        {state === "copied" ? "Copied" : state === "failed" ? "Select it" : "Copy"}
      </button>
      <span role="status" style={srOnly}>
        {state === "copied" ? `${label} copied` : state === "failed" ? "Copy failed" : ""}
      </span>
      <pre tabIndex={0} aria-label={label} {...stylex.props(in_.pre)}>
        <code>{code}</code>
      </pre>
    </div>
  )
}

export function Install() {
  const kit = useBeamKit("install", 1, 14)
  return (
    <section
      ref={kit.section}
      id="install"
      aria-labelledby="install-title"
      {...stylex.props(s.section, in_.section)}
    >
      <Seam />
      <Field kit={kit} sx={in_.field} amp={8}>
        <div {...stylex.props(s.dots, s.dotsFade)} />
      </Field>
      <Cat kit={kit} sx={in_.cat} />
      <BeamCanvas kit={kit} />
      <div {...stylex.props(s.inner)}>
        <div {...stylex.props(in_.top)}>
          <Heading id="install-title">Install v{releaseVersion}</Heading>
          <ul aria-label="Requirements" {...stylex.props(in_.facts)}>
            <li {...stylex.props(in_.fact)}>OpenCode Desktop {openCodeVersion}</li>
            <li {...stylex.props(in_.fact)}>No build step</li>
          </ul>
        </div>

        <ol {...stylex.props(in_.steps)}>
          <li {...stylex.props(in_.step, in_.stepWide)}>
            <div {...stylex.props(in_.stepHead)}>
              <span aria-hidden="true" {...stylex.props(in_.stepNum)}>
                1
              </span>
              <h3 {...stylex.props(in_.stepTitle)}>Install LAZERS</h3>
            </div>
            <p {...stylex.props(in_.note)}>
              For a fresh global install, run this in a terminal. For project-only installs or
              upgrades, follow the{" "}
              <a href={links.install} {...stylex.props(t.inkLink)}>
                install guide
              </a>{" "}
              to keep a single registration and preserve your options.
            </p>
            <CodeBlock code={INSTALL_SH} label="install commands" />
          </li>
          <li {...stylex.props(in_.step)}>
            <div {...stylex.props(in_.stepHead)}>
              <span aria-hidden="true" {...stylex.props(in_.stepNum)}>
                2
              </span>
              <h3 {...stylex.props(in_.stepTitle)}>Restart OpenCode</h3>
            </div>
            <p {...stylex.props(in_.note)}>
              Restart Desktop and its background service so both load the new version.
            </p>
          </li>
          <li {...stylex.props(in_.step)}>
            <div {...stylex.props(in_.stepHead)}>
              <span aria-hidden="true" {...stylex.props(in_.stepNum)}>
                3
              </span>
              <h3 {...stylex.props(in_.stepTitle)}>Pick Architect</h3>
            </div>
            <p {...stylex.props(in_.note)}>
              Select <strong {...stylex.props(s.strong)}>Architect</strong> from the agent list,
              describe your change, then open the Tasks panel to follow the work.
            </p>
          </li>
        </ol>

        <nav aria-label="Install resources" {...stylex.props(in_.links)}>
          <a href={links.install} {...stylex.props(in_.bigLink, t.inkLink)}>
            Full install guide
          </a>
          <a href={links.firstTask} {...stylex.props(in_.bigLink, t.inkLink)}>
            Your first task
          </a>
          <a href={links.npm} {...stylex.props(in_.bigLink, t.inkLink)}>
            npm package
          </a>
        </nav>
      </div>
    </section>
  )
}

/* ================================================================== */
/* Footer                                                               */
/* ================================================================== */
const ft = stylex.create({
  footer: {
    position: "relative",
    zIndex: 3,
    backgroundColor: color.ink,
    color: color.paper,
    paddingInline: "clamp(18px, 4vw, 64px)",
    paddingBlock: "clamp(28px, 3vw, 44px)",
  },
  inner: {
    maxWidth: 1360,
    marginInline: "auto",
    display: "grid",
    gridTemplateColumns: { default: "1fr", [bp.panels]: "auto 1fr auto" },
    alignItems: "center",
    gap: { default: 18, [bp.panels]: "3vw" },
  },
  mark: {
    fontFamily: type.face,
    fontStretch: "125%",
    fontStyle: "italic",
    fontWeight: 900,
    fontSize: 34,
    lineHeight: 1,
    color: color.magenta,
    transform: "rotate(-3deg)",
  },
  nav: { display: "flex", gap: 24, flexWrap: "wrap" },
  link: {
    fontFamily: type.face,
    fontStretch: "72%",
    fontStyle: "italic",
    fontWeight: 800,
    textTransform: "uppercase",
    fontSize: 20,
    minHeight: 44,
    display: "inline-flex",
    alignItems: "center",
  },
  note: { fontSize: 14, lineHeight: 1.5, color: color.peri, maxWidth: "52ch" },
})

export function Footer() {
  return (
    <footer {...stylex.props(ft.footer)}>
      <div {...stylex.props(ft.inner)}>
        <p aria-hidden="true" {...stylex.props(ft.mark)}>
          LAZERS
        </p>
        <nav aria-label="Footer" {...stylex.props(ft.nav)}>
          <a href={links.docs} {...stylex.props(ft.link, t.inkLink)}>
            Docs
          </a>
          <a href={links.github} {...stylex.props(ft.link, t.inkLink)}>
            GitHub
          </a>
          <a href={links.release} {...stylex.props(ft.link, t.inkLink)}>
            Release notes
          </a>
          <a href="#install" {...stylex.props(ft.link, t.inkLink)}>
            Install
          </a>
          <a href="#top" {...stylex.props(ft.link, t.inkLink)}>
            Back to cover
          </a>
        </nav>
        <p {...stylex.props(ft.note)}>
          v{releaseVersion} &middot; Built for OpenCode Desktop &middot; Runs inside OpenCode with
          no separate service.
        </p>
      </div>
    </footer>
  )
}
