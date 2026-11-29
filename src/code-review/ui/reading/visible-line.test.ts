import { expect, test } from "bun:test"
import { visibleLine } from "./visible-line.ts"

test("captures the visible logical row and its offset, ignoring unloaded placeholders", () => {
  const row = {
    dataset: { line: "42", lineType: "change-deletion" },
    getBoundingClientRect: () => ({ top: 94, bottom: 112, height: 18 }),
    closest: () => null,
  }
  const item = {
    hasAttribute: () => false,
    shadowRoot: { querySelectorAll: () => [row] },
  }
  const placeholder = {
    hasAttribute: () => true,
    shadowRoot: { querySelectorAll: () => [row] },
  }
  const container = { getBoundingClientRect: () => ({ top: 100 }) }
  expect(
    visibleLine(container as never, [
      { id: "waiting", element: placeholder as never },
      { id: "source", element: item as never },
    ]),
  ).toEqual({ itemID: "source", line: 42, side: "deletions", offset: -6 })
})
