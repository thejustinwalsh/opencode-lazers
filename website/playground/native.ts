import { T0 } from "../demo/src/story"
import hero from "../demo/stories/hero"
import { nativeRead } from "../demo/src/panels/tasks-answers"
const list = nativeRead(hero.initial, "nativeList", {})
if (!list || !("items" in list)) throw Error("No tasks")
console.log(
  JSON.stringify({
    list,
    details: Object.fromEntries(
      list.items.map(({ taskID }) => [
        taskID,
        nativeRead(hero.initial, "nativeDetail", { taskID }, T0 + 5000),
      ]),
    ),
  }),
)
