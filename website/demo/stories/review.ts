import { DEMOS } from "../../src/demos"
import { defineStory } from "../src/story"
const { steps, size } = DEMOS.review
const upload = "src/sync/upload.ts",
  queue = "src/sync/queue.ts"
const before = "function retryUpload(job: Job)",
  after = "function retryUpload(job: Job, limit: number)"
const section = (name: string, headPath: string, startLine: number, signature: string) => ({
  name,
  id: name,
  change: "body",
  symbolKind: "function",
  headPath,
  headRange: { startLine },
  headSymbol: { signature, edits: [] as number[][] },
})
const initial = {
  comparison: {
    taskReference: "LZ-202",
    taskTitle: "Limit retries for failed uploads",
    changedCount: 2,
    identity: { baseRevision: "47ac219", headRevision: "ef206cd" },
  },
  files: [upload, queue].map((path) => ({ path, status: "Modified" })),
  impact: {
    sections: [
      {
        ...section("retryUpload", upload, 18, after),
        change: "sig",
        basePath: upload,
        baseSymbol: { signature: before, edits: [] },
        headSymbol: { signature: after, edits: [[after.indexOf(","), after.length - 1]] },
      },
      section("flushQueue", queue, 32, "function flushQueue(jobs: Job[])"),
      section("resumeUpload", upload, 51, "function resumeUpload(job: Job)"),
    ],
    graph: {
      filesScanned: 2,
      relations: ["flushQueue", "resumeUpload"].map((name, i) => ({
        id: name,
        targetID: "retryUpload",
        targetName: "retryUpload",
        callerName: name,
        callerPath: i ? upload : queue,
        callerStartLine: i ? 51 : 32,
        references: 1,
        status: "updated",
        kind: "call",
      })),
    },
  },
  expand: "",
}
export default defineStory({
  id: "review",
  panel: "review",
  title: "Semantics",
  size,
  initial,
  chapters: [...steps],
  steps: [
    { at: 0, chapter: "signature" },
    { at: 5000, chapter: "callers", data: { expand: "retryUpload" } },
  ],
  end: 11000,
})
