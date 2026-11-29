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
    getBoundingClientRect: () => ({ top: 90, bottom: 200, height: 110 }),
    shadowRoot: { querySelectorAll: () => [row] },
  }
  const placeholder = {
    hasAttribute: () => true,
    getBoundingClientRect: () => ({ top: 200, bottom: 300, height: 100 }),
    shadowRoot: { querySelectorAll: () => [row] },
  }
  const container = { getBoundingClientRect: () => ({ top: 100, bottom: 500 }) }
  expect(
    visibleLine(container as never, [
      { id: "waiting", element: placeholder as never },
      { id: "source", element: item as never },
    ]),
  ).toEqual({ itemID: "source", line: 42, side: "deletions", offset: -6 })
  expect(
    visibleLine(container as never, [
      {
        id: "waiting",
        element: {
          ...placeholder,
          getBoundingClientRect: () => ({ top: 90, bottom: 200, height: 110 }),
        } as never,
      },
      {
        id: "offscreen",
        element: {
          ...item,
          getBoundingClientRect: () => ({ top: 200, bottom: 300, height: 100 }),
        } as never,
      },
    ]),
  ).toBeUndefined()
})
