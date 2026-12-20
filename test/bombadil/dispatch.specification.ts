import { always, eventually } from "@antithesishq/bombadil"
import { actions, extract } from "@antithesishq/bombadil/terminal"
import { CharSet } from "@antithesishq/bombadil/actions"
export { exitSuccess } from "@antithesishq/bombadil/terminal/defaults/properties"

const output = extract((state) =>
  Array.from({ length: state.grid.size.rows }, (_, n) => state.grid.rowText(n).trim()).join("\n"),
)
const ready = () => output.current.split("\n").includes("READY")
const fact = (name: string) =>
  Number(output.current.match(new RegExp(`(?:^|\\s)${name} (\\d+)(?:\\s|$)`))?.[1] ?? -1)

export const driverStarts = eventually(ready).within(15, "seconds")
export const exercisesDispatch = eventually(() => ready() && fact("PROMPTS") > 0).within(
  30,
  "seconds",
)
export const commandSettles = always(() =>
  output.current.split("\n").includes("BUSY") ? eventually(ready).within(45, "seconds") : true,
)
export const noRuntimeViolation = always(() => !output.current.includes("VIOLATION"))
export const noDuplicateDispatch = always(
  () =>
    !ready() ||
    ["DUP_PROMPTS", "DUP_CREATES", "DUP_TASKS", "DUP_SESSIONS"].every((name) => fact(name) === 0),
)
export const respectsAuthorityAndPause = always(
  () => !ready() || ["BOUND", "PREREQUISITE", "PAUSE_SAFE"].every((name) => fact(name) === 1),
)
export const sharedCheckoutSerial = always(
  () => !ready() || !output.current.includes("MODE shared") || fact("ACTIVE") <= 1,
)
export const acceptedHasAllTasks = always(
  () => !ready() || !output.current.includes("PLAN accepted") || fact("ACCEPTED") === fact("TOTAL"),
)
export const terminalHasNoActiveAttempt = always(
  () => !ready() || !/PLAN (accepted|cancelled)/.test(output.current) || fact("ACTIVE") === 0,
)
export const noDispatchBeforeRun = always(
  () => !ready() || fact("REQUESTED") === 1 || fact("PROMPTS") === 0,
)

export const commands = actions(() => {
  if (!ready()) return [{ Wait: {} }]
  const plan = output.current.match(/PLAN ([a-z-]+)/)?.[1]
  const available = ["tick", "restart", "replay"]
  if (plan === "draft") available.push("run", "run", "lose", "cancel")
  if (plan === "running" || plan === "blocked")
    available.push(
      "complete",
      "complete",
      "drain",
      "drain",
      "land",
      "lose",
      "cancel",
      fact("PAUSED") ? "unpause" : "pause",
    )
  if (["accepted", "cancelled", "failed"].includes(plan ?? ""))
    available.push("isolated", "shared", "dependent")
  return available.map((command) => ({
    TypeText: { CharSet: CharSet.fromLiterals(command + "\n") },
  }))
})
