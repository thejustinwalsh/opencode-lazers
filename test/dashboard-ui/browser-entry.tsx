import { render } from "solid-js/web"
import type { OperatorScope } from "../../src/projects/operator-contract.ts"
import { writeFrame } from "../../src/streams/frame.ts"
import { NativeDialog } from "../dashboard-shell/native-dialog.tsx"
import { find, requireLayout, slot } from "../dashboard-shell/browser-layout.ts"
import { mountLauncher } from "./launcher-entry.tsx"
import radar from "../../src/radar/panel.css?inline"

const directory = "/dashboard/live"
const registry: OperatorScope = {
  target: { kind: "all" },
  directories: [directory],
  coverage: {
    datastore: { kind: "lazers-plugin-database", id: "browser-fixture" },
    sources: {
      tasks: "stored-projection",
      radar: "stored-projection",
      models: "stored-projection",
    },
    projects: [
      {
        key: "live",
        code: "LIVE",
        name: "Live fixture",
        loaded: true,
        checkouts: [{ directory, canonicalDirectory: directory, loaded: true }],
      },
    ],
    gaps: [],
  },
}
const bytes = new ArrayBuffer(32)
writeFrame(bytes, 0, {}, { count: 0, before: 0, after: 0, revision: 1 }, [])
const frame = { seq: 1, data: btoa(String.fromCharCode(...new Uint8Array(bytes))) }
const client = {
  debug: { location: { list: async () => [{ directory }] } },
  project: { list: async () => [{ id: "native-live", canonical: directory }] },
  rpc: () => ({
    operatorScope: async () => registry,
    openOperator: async () => frame,
    close: async () => {},
    read: async () => frame,
    events: {
      subscribe: async function* () {
        yield* []
      },
    },
  }),
  event: {
    subscribe: async function* () {
      yield* []
    },
  },
}

const geometry = (id: string) => find(`#${id} ${slot("container")}`).getBoundingClientRect()
const near = (actual: number, expected: number, description: string) =>
  requireLayout(Math.abs(actual - expected) <= 1, `${description}: ${actual} ≠ ${expected}`)
const tick = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

async function probe() {
  const style = document.createElement("style")
  style.textContent = radar
  document.head.append(style)
  render(
    () => (
      <NativeDialog
        id="other"
        size="x-large"
        title="Other dialog"
        description="Native sibling"
        close={() => {}}
      >
        Other dialog
      </NativeDialog>
    ),
    find("#other-root"),
  )
  const other = JSON.stringify(geometry("other"))
  const launcher = mountLauncher(find("#dashboard-root"), client as never)
  launcher.open()
  await tick()
  await tick()
  const dialog = find("#live-dashboard")
  const modal = geometry(dialog.id)
  const titleBar = find("#standard-header").getBoundingClientRect()
  near(modal.left, 16, "left inset")
  near(modal.top - titleBar.bottom, 16, "inset beneath the title bar")
  near(innerWidth - modal.right, 16, "right inset")
  near(innerHeight - modal.bottom, 16, "bottom inset")
  const companion = find(".lazers-dashboard-companion", dialog)
  const toolbar = find('[role="tablist"][aria-label="Dashboard tabs"]', dialog)
  const scope = find<HTMLSelectElement>(
    ".lazers-dashboard-controls label:nth-child(2) select",
    dialog,
  )
  requireLayout(toolbar.parentElement?.contains(scope), "tabs must share the scope toolbar")
  const aligned = () => {
    const toolbarBounds = toolbar.getBoundingClientRect()
    const scopeBounds = scope.getBoundingClientRect()
    const paneBounds = find(
      ".lazers-dashboard-region:has(> .lazers-dashboard-companion)",
      dialog,
    ).getBoundingClientRect()
    near(toolbarBounds.left, paneBounds.left, "tabs align with the right pane")
    near(toolbarBounds.right, paneBounds.right, "tab bar spans the right pane")
    requireLayout(
      scopeBounds.top < toolbarBounds.bottom && toolbarBounds.top < scopeBounds.bottom,
      "wide Dashboard tabs should share the scope row",
    )
  }
  if (innerWidth >= 800) aligned()
  requireLayout(
    !dialog.querySelector('[aria-label="Radar view"], .lazers-radar-scope'),
    "Dashboard Radar must use global scope and Flow",
  )
  requireLayout(
    [...toolbar.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent).join(",") ===
      "Tasks,Agents",
    "Only Tasks and Agents are Dashboard tabs",
  )
  const selectedTab = find('[aria-selected="true"]', toolbar)
  const tabStyle = getComputedStyle(selectedTab)
  requireLayout(
    parseFloat(tabStyle.paddingInlineStart) > 0 && parseFloat(tabStyle.borderBlockEndWidth) === 2,
    "Dashboard tabs must render spacing and a selected underline",
  )
  const split = find(".lazers-dashboard-split", dialog)
  requireLayout(!dialog.querySelector('[aria-label="Checkout"]'), "Dashboard uses global Scope")
  requireLayout(
    getComputedStyle(find(".lazers-dashboard-region", split)).scrollbarGutter === "stable",
    "panel scrollbars must reserve space",
  )
  for (const button of toolbar.querySelectorAll('[role="tab"]')) {
    if (!(button instanceof HTMLButtonElement)) continue
    button.click()
    const pane = find(".lazers-dashboard-feature:not([hidden])", companion)
    requireLayout(pane.offsetHeight >= 100, `Collapsed ${button.textContent} pane`)
    requireLayout(pane.childElementCount > 0, `Missing ${button.textContent} surface`)
    if (button.textContent === "Agents") {
      const modelsTabs = find('[aria-label="Agents views"]', pane)
      const assignments = find<HTMLButtonElement>('[role="tab"]:nth-child(2)', modelsTabs)
      assignments.click()
      requireLayout(assignments.getAttribute("aria-selected") === "true", "Assignments tab opens")
      requireLayout(pane.textContent?.includes("All projects"), "Assignments is global")
    }
    near(
      pane.getBoundingClientRect().bottom,
      companion.getBoundingClientRect().bottom,
      "panel fill",
    )
  }
  const availableHeight = innerHeight - titleBar.bottom
  requireLayout(
    split.offsetHeight >= Math.min(availableHeight - 150, 250),
    "dashboard body collapsed",
  )
  requireLayout(JSON.stringify(geometry("other")) === other, "another dialog moved")
  const radarDetails = find<HTMLButtonElement>('button[aria-label="Collapse details"]', dialog)
  radarDetails.click()
  requireLayout(
    dialog.querySelector('button[aria-label="Expand details"]'),
    "Radar did not collapse",
  )
  const divider = find<HTMLElement>('[aria-label="Resize dashboard panes"]', dialog)
  if (getComputedStyle(divider).display !== "none") {
    divider.focus()
    requireLayout(document.activeElement === divider, "splitter is not focusable")
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
    near(Number(divider.getAttribute("aria-valuenow")), 60, "LTR split")
    aligned()
    document.documentElement.dir = "rtl"
    divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
    near(Number(divider.getAttribute("aria-valuenow")), 55, "RTL split")
    aligned()
  }
  dialog
    .querySelector('[role="dialog"]')
    ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  requireLayout(!document.getElementById("live-dashboard"), "Escape did not close Dashboard")
  requireLayout(JSON.stringify(geometry("other")) === other, "another dialog moved on close")
  launcher.dispose()
  return { width: innerWidth, height: innerHeight, baseline: false }
}

void probe().then(
  (value) => {
    parent.document.body.dataset.probe = JSON.stringify(value)
  },
  (error) => {
    parent.document.body.dataset.probe = JSON.stringify({ error: String(error) })
  },
)
