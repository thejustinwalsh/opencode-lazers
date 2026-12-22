import { expect, test } from "bun:test"
import { check, scanFile } from "./check-show-reads.ts"
test("Rune panel reads use the reviewed server methods", () => {
  expect(check()).toContain("lazers.tasks.nativeTrajectory")
  expect(() => scanFile("new.js", 'Server.RpcAsync("lazers.models", "allRows", {}, {})')).toThrow(
    "allRows",
  )
  expect(() =>
    scanFile(
      "tasks.js",
      'function rpc(scope, method, input) { return Server.RpcAsync("lazers.tasks", method, input, {}) } rpc(scope, "allRows", {})',
    ),
  ).toThrow("allRows")
})
