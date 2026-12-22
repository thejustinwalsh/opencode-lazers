/**
 * A demo story: panel data and chapter transitions, on one virtual clock.
 * Authored in TypeScript (website/demo/stories/*.ts), type-checked against each panel's read
 * contracts, validated against the contracts' schemas by scripts/build-website-demo.ts and
 * emitted as JSON (public/demo/stories/<id>.json).
 */
export type PanelID = "tasks" | "radar" | "trajectory" | "models" | "review"

export interface Step<D> {
  /** Story time, ms. */
  at: number
  /** Starts a chapter: its first step carries the chapter's name. */
  chapter?: string
  /** Shallow patch of the panel's data; the host answers later reads from the merged result. */
  data?: Partial<D>
  rune?: object
}

export interface ChapterDef {
  name: string
  caption: string
  /** Rune renders a canvas, so target task IDs instead of DOM selectors. */
  task?: { n: number; inspect: boolean }
}

export interface StorySource<D> {
  id: string
  panel: PanelID
  title: string
  /** Design size of the host shell in CSS px; the page scales the iframe to fit. */
  size: { width: number; height: number }
  /** Full data the panel starts with, before any step. */
  initial: D
  chapters: ChapterDef[]
  steps: Step<D>[]
  /** Story time at which the story ends, ms. */
  end: number
  /** Chapter whose final state is the static frame (reduced motion). Defaults to the last. */
  staticChapter?: string
}

/** A compiled story: the source as JSON, with chapters timed from their steps. */
export interface Story<D = unknown> extends Omit<StorySource<D>, "chapters"> {
  chapters: (ChapterDef & { at: number; ms: number })[]
}

/** Authoring helper: keeps `D` inferred so patches and initial data are checked against it. */
export function defineStory<D>(source: StorySource<D>): StorySource<D> {
  return source
}

export function compile<D>(source: StorySource<D>): Story<D> {
  const starts = new Map<string, number>()
  for (const step of source.steps) if (step.chapter) starts.set(step.chapter, step.at)
  const chapters = source.chapters.map((chapter, index, all) => {
    const at = starts.get(chapter.name)
    if (at === undefined)
      throw new Error(`Story ${source.id}: chapter "${chapter.name}" has no step that starts it`)
    const next = all[index + 1] ? starts.get(all[index + 1]!.name) : source.end
    return { ...chapter, at, ms: Math.max(1, (next ?? source.end) - at) }
  })
  const steps = [...source.steps].sort((a, b) => a.at - b.at)
  return { ...source, chapters, steps }
}

/** The data at story time `t`: initial, then every step patch up to and including `t`. */
export function dataAt<D>(story: Pick<Story<D>, "initial" | "steps">, t: number): D {
  let data = story.initial
  for (const step of story.steps) {
    if (step.at > t) break
    if (step.data) data = { ...data, ...step.data }
  }
  return data
}

/** Story time zero as wall-clock time: the demo's `Date.now()` is this plus the story clock. */
export const T0 = Date.UTC(2026, 10, 19, 14, 0, 0)
