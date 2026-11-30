import { render } from "solid-js/web"
import {
  checkInspector,
  checkLayout,
  checkResize,
  checkRTL,
  checkShortStack,
  find,
  measureModal,
  otherDialogGeometry,
  requireLayout,
  slot,
} from "./browser-layout.ts"
import { mountDashboard } from "./dom-entry.tsx"
import { NativeDialog } from "./native-dialog.tsx"

function probe(frame: HTMLIFrameElement) {
  const baseline = document.getElementById("dashboard-baseline-css")?.textContent
  const width = Number(frame.dataset.width)
  const height = Number(frame.dataset.height)
  requireLayout(innerWidth === width && innerHeight === height, "incorrect fixture viewport")
  render(
    () => (
      <NativeDialog
        id="other"
        size="x-large"
        title="Other dialog"
        description="Not Dashboard"
        close={() => {}}
      >
        Other dialog
      </NativeDialog>
    ),
    find("#other-root"),
  )
  const other = JSON.stringify(otherDialogGeometry())
  const dashboard = mountDashboard(find("#dashboard-root"), baseline ?? undefined)
  const show = () => {
    dashboard.command.run()
    dashboard.show()
  }
  show()
  const { modal, header, split } = measureModal()
  if (!baseline) {
    requireLayout(other === JSON.stringify(otherDialogGeometry()), "another dialog changed on open")
    checkLayout()
    if (width === 360 && height === 400) checkShortStack()
    if (width === 800 && height === 400) {
      checkRTL()
      frame.style.height = "240px"
      checkLayout()
      checkInspector()
      frame.style.height = `${height}px`
    }
    if (width === 1280 && height === 800) checkResize(frame)
    find<HTMLButtonElement>(`#dashboard ${slot("close-button")}`).click()
    requireLayout(!document.getElementById("dashboard"), "Close did not dismiss Dashboard")
    requireLayout(
      other === JSON.stringify(otherDialogGeometry()),
      "another dialog changed on close",
    )
    show()
    checkLayout()
  }
  return {
    width,
    height,
    baseline: Boolean(baseline),
    modal: [modal.width, modal.height],
    header: header.height,
    split: split.height,
  }
}

try {
  const measured = probe(window.frameElement as HTMLIFrameElement)
  parent.document.body.dataset.probe = JSON.stringify(measured)
} catch (error) {
  parent.document.body.dataset.probe = JSON.stringify({ error: String(error) })
}
