import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import { runInNewContext } from "node:vm"

test("Changes registers without access to OpenCode's built-in plugin contracts", async () => {
  const file = new URL("../desktop/rune/review.js", import.meta.url)
  const require = createRequire(file)
  const module = { exports: { registerReview: (_ctx: unknown) => {} } }
  runInNewContext(await Bun.file(file).text(), {
    module,
    require: (id: string) => (id === "@opencode/ui" ? {} : require(id)),
  })
  const panels: string[] = []
  module.exports.registerReview({
    services: {
      Contracts: {
        Use() {
          throw new Error("reserved for built-in plugins")
        },
      },
      Sessions: { RoutedChanged: { Connect() {} } },
    },
    CreateSignal() {
      return {}
    },
    AddPanel({ id }: { id: string }) {
      panels.push(id)
    },
    AddCommand() {},
  })
  expect(panels).toEqual(["review"])
})
