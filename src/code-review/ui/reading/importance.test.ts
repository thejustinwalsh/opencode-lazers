import { describe, expect, test } from "bun:test"
import type { ReviewFile } from "../model/files.ts"
import { orderReviewFiles, readingImportance } from "./importance.ts"
import { changeCandidates } from "./navigation.ts"

const oid = (n: number) => n.toString(16).padStart(40, "0")
const file = (
  path: string,
  kind: "text" | "binary" = "text",
  status: ReviewFile["status"] = "modified",
  hunks: ReviewFile["hunks"] = [],
) =>
  ({
    path,
    status,
    base: { side: "base", revision: oid(1), kind, size: 10 },
    head: { side: "head", revision: oid(2), kind, size: 10 },
    hunks,
  }) as ReviewFile

describe("reading importance", () => {
  const inventory = [
    file("src/old.ts", "text", "deleted"),
    file("pnpm-lock.yaml"),
    file("assets/diagram.png", "binary"),
    file("docs/readme.md"),
    file("generated/api.generated.ts"),
    file("tests/reader.test.ts"),
    file("a/package.json"),
    file("src/z-feature.ts", "text", "modified", [
      { baseStart: 1, baseEnd: 1, headStart: 1, headEnd: 5 },
    ]),
    file("src/a-feature.ts"),
    file("src/conflict.ts", "text", "conflicted"),
    file("src/unavailable.ts", "text", "unavailable"),
  ]

  test("orders source-grounded categories before generated, lock, and opaque content", () => {
    const ranked = orderReviewFiles(inventory)
    expect(ranked.map((entry) => entry.path)).toEqual([
      "src/conflict.ts",
      "src/unavailable.ts",
      "src/z-feature.ts",
      "src/a-feature.ts",
      "src/old.ts",
      "a/package.json",
      "tests/reader.test.ts",
      "docs/readme.md",
      "generated/api.generated.ts",
      "pnpm-lock.yaml",
      "assets/diagram.png",
    ])
  })

  test("returns concise deterministic rationales from path and inventory facts", () => {
    expect(readingImportance(inventory[7]!)).toMatchObject({
      label: "source",
      rationale: "Source-code changes are grouped near the top.",
      changedLines: 6,
    })
    expect(readingImportance(file("pnpm-lock.yaml")).label).toBe("lockfile")
    expect(readingImportance(file("assets/diagram.png", "binary")).rationale).toContain("Non-text")
  })

  test("change traversal follows ranked Pierre order in both directions", () => {
    const ranked = orderReviewFiles(inventory)
    expect(changeCandidates(ranked, "src/unavailable.ts", 1).map((entry) => entry.path)).toEqual(
      ranked.slice(2).map((entry) => entry.path),
    )
    expect(changeCandidates(ranked, "pnpm-lock.yaml", -1).map((entry) => entry.path)).toEqual(
      ranked
        .slice(
          0,
          ranked.findIndex((entry) => entry.path === "pnpm-lock.yaml"),
        )
        .reverse()
        .map((entry) => entry.path),
    )
  })

  test("ties use a stable path comparison independent of locale", () => {
    expect(
      orderReviewFiles([file("src/z.ts"), file("src/a.ts")]).map((entry) => entry.path),
    ).toEqual(["src/a.ts", "src/z.ts"])
  })
})
