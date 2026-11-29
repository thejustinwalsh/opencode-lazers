import { Command, MenuItem, Panel, Style, bindPlugin } from "@opencode/plugin/gui"
import type { PanelProps, SessionRef } from "@opencode/plugin/gui"
import { lazy } from "solid-js"
import type { ReviewContext, ReviewOpeners } from "./panel.tsx"
import { navigate, initialReviewView } from "./state.ts"
import type { ReviewOpenRequest } from "./state.ts"
import { changesLabels } from "./labels.ts"
import css from "./panel.css?inline"

/** Opens Review on a task in a session, at a comparison, file and lines when given. */
export type ReviewOpener = (session: SessionRef, open: ReviewOpenRequest) => void

export const REVIEW_PANEL_ID = "review"

/**
 * The renderer (Pierre, Shiki) loads with the panel's first render, in the window: its modules
 * read browser globals as they load, and the plugin's other processes never render a panel.
 */
const ReviewPanel = lazy(() =>
  import("./panel.tsx").then((module) => ({ default: module.ReviewPanel })),
)

/** Task-specific code review uses the plugin-scoped panel ID. */
export function setupReviewPanel(ctx: ReviewContext, openers: ReviewOpeners): ReviewOpener {
  const Ui = ctx.ui
  const key = `${ctx.id}:${REVIEW_PANEL_ID}`
  const openReview: ReviewOpener = (session, open) => {
    ctx.stores.reviewView(session).update((draft) => {
      draft.projects[open.projectDirectory] = navigate(
        draft.projects[open.projectDirectory] ?? initialReviewView,
        open,
      )
    })
    ctx.layout.open(key, session, { tab: "select" })
  }
  const tab = {
    id: REVIEW_PANEL_ID,
    title: changesLabels.panel,
    closable: "hover" as const,
    label: () => (
      <div class="flex min-w-0 items-center gap-1.5">
        <Ui.Icon name="review" size="small" class="shrink-0" />
        <span class="truncate">{changesLabels.panel}</span>
      </div>
    ),
  }
  const open = () => {
    const session = ctx.sessions.current()
    if (session?.location) ctx.layout.open(key, session, { tab: "select" })
  }
  ctx.add(Style, css)
  ctx.add(Panel, {
    id: REVIEW_PANEL_ID,
    region: "side",
    list: (input) => (input.open.includes(tab.id) ? [tab] : []),
    render: bindPlugin((props: PanelProps) => (
      <ReviewPanel {...props} ctx={ctx} openers={{ ...openers, openReview }} />
    )),
  })
  ctx.add(Command, {
    id: "review.open",
    title: changesLabels.command,
    section: "session",
    slash: { name: "lz-review" },
    run: open,
  })
  // After Tasks (40) and Trajectory (50); see the ordering note in tasks/panel.tsx.
  ctx.add(MenuItem, {
    id: "review.open",
    menu: "session.panel",
    title: changesLabels.panel,
    icon: "review",
    order: 45,
    run: open,
  })
  return openReview
}
