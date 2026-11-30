import { render } from "solid-js/web"
import { DashboardShell } from "../../src/dashboard/shell.tsx"
import type { Ui } from "@opencode/plugin/gui"
import { detailsPaneStyles } from "../../src/details-pane.css.ts"
import radarStyles from "../../src/radar/panel.css?inline"
import dashboardStyles from "../../src/dashboard/style.css?inline"

const style = document.createElement("style")
style.textContent = detailsPaneStyles + radarStyles + dashboardStyles
document.head.append(style)
const ui = { Icon: () => <span /> } as unknown as Ui
render(
  () => (
    <DashboardShell
      ui={ui}
      preferences={{ split: 55, selected: "one", detailOpen: false, detailSize: 0.4, flow: null }}
    />
  ),
  document.getElementById("dashboard-root")!,
)
