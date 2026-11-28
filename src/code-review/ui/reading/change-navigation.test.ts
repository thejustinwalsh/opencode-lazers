import { describe, expect, test } from "bun:test"
import type { CodeViewScrollTarget } from "@pierre/diffs"
import type { ReviewFile } from "../model/files.ts"
import type { ReviewCodeViewHandle } from "../renderer/code-view.tsx"
import type { FileView, ReviewSession } from "../session.ts"
import { createChangeTraversal } from "./change-traversal.ts"

describe("bounded change traversal", () => {
  test("continues after a bounded scan instead of eagerly reading the whole comparison", async () => {
    const files = Array.from({ length: 40 }, (_, index) => ({
      path: `src/file-${index.toString().padStart(2, "0")}.ts`,
    })) as ReviewFile[]
    const currentPath = "src/current.ts"
    files.unshift({ path: currentPath } as ReviewFile)
    const loaded: string[] = []
    const targets: CodeViewScrollTarget[] = []
    const session = {
      files: () => files,
      ensure: async (path: string) => {
        loaded.push(path)
      },
      view: (path: string): FileView =>
        path === "src/file-20.ts"
          ? {
              phase: "ready",
              engine: "line",
              added: 1,
              removed: 0,
              regions: [{ side: "additions", line: 8, endLine: 8 }],
            }
          : { phase: "opaque" },
    } as unknown as ReviewSession
    const handle = {
      scrollTo(target: CodeViewScrollTarget) {
        targets.push(target)
      },
    } as ReviewCodeViewHandle
    const input = {
      session,
      handle,
      topPath: currentPath,
      selection: undefined,
      direction: 1 as const,
      isCurrent: () => true,
    }

    const traversal = createChangeTraversal()
    await traversal.step(input)
    expect(loaded).toHaveLength(16)
    expect(targets).toHaveLength(0)

    await traversal.step(input)
    expect(loaded.slice(16)).toEqual([
      "src/file-16.ts",
      "src/file-17.ts",
      "src/file-18.ts",
      "src/file-19.ts",
      "src/file-20.ts",
    ])
    expect(targets.at(-1)).toMatchObject({
      type: "line",
      id: "src/file-20.ts",
      lineNumber: 8,
    })
  })
})
