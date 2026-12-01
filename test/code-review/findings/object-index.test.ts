import { expect, test } from "bun:test"
import { rmSync } from "node:fs"
import type { CodeReviewFixtureResources } from "../../../src/code-review/analysis/test-fixture.ts"
import { CodeReviewStore } from "../../../src/code-review/comparisons/store.ts"
import { FindingInventory } from "../../../src/code-review/findings/inventory.ts"
import { createShippedFindingFixture, existingCopy } from "./fixture.ts"

test("existing comparisons upgrade to bounded blob lookups without excluding unchanged copies", async () => {
  const resources: CodeReviewFixtureResources = { repositories: [], roots: [] }
  try {
    const { fixture, comparison } = await createShippedFindingFixture(resources, { moves: true })
    const { repository, resolver, projectDirectory } = fixture
    const { comparisonID } = comparison.identity
    const baseObject = resolver.store.file(comparisonID, "base", "src/moved.ts")!.objectID!
    const copy = resolver.store.file(comparisonID, "base", existingCopy)!
    expect(copy.changed).toBe(false)
    const plan = () =>
      repository.read((db) =>
        db
          .prepare<{ detail: string }, [string, string, string, string]>(
            `EXPLAIN QUERY PLAN SELECT path FROM code_review_files
             WHERE project_directory=? AND comparison_id=? AND side=? AND object_id=?
             LIMIT 2`,
          )
          .all(projectDirectory, comparisonID, "base", baseObject)
          .map(({ detail }) => detail)
          .join("\n"),
      )
    repository.atomic((db) =>
      db.exec(`
        DROP INDEX code_review_files_side_object;
        UPDATE schema_modules SET generation=3 WHERE module='code-review';
      `),
    )
    expect(plan()).not.toContain("object_id=?")
    const upgraded = new CodeReviewStore(repository)
    expect(upgraded.comparison(comparisonID)).toEqual(comparison)
    expect(plan()).toContain("USING COVERING INDEX code_review_files_side_object")
    expect(plan()).toContain("(project_directory=? AND comparison_id=? AND side=? AND object_id=?)")

    const inventory = new FindingInventory(resolver, comparison)
    expect(inventory.uniqueObjectPath("base", baseObject)).toBe("src/moved.ts")
    expect(inventory.uniqueObjectPath("head", baseObject)).toBe("src/relocated.ts")
    expect(inventory.uniqueObjectPath("base", copy.objectID!)).toBeUndefined()
    expect(inventory.uniqueObjectPath("head", copy.objectID!)).toBeUndefined()
  } finally {
    for (const repository of resources.repositories) repository.close()
    for (const root of resources.roots) rmSync(root, { recursive: true, force: true })
  }
})
