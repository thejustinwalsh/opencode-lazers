import { expect, test } from "bun:test"
import { stories } from "../stories/index.ts"
import { compile, dataAt } from "../src/story.ts"
import { nativeRead, taskID, type TasksData } from "../src/panels/tasks-answers.ts"

test("Rune chapters cover the full tutorial and seek to available task details", () => {
  for (const source of stories) {
    const story = compile(source)
    let end = 0
    for (const chapter of story.chapters) {
      expect(chapter.at, story.id).toBe(end)
      end += chapter.ms
      if (!chapter.task) continue
      const data: TasksData = dataAt(story, chapter.at)
      const detail = nativeRead(data, "nativeDetail", { taskID: taskID(chapter.task.n) })
      expect(detail, story.id + " " + chapter.name).toMatchObject({ status: "found" })
    }
    expect(end, story.id).toBe(story.end)
  }
})
