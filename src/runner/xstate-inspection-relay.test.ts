import { expect, test } from "bun:test"
import { inspectionRelayPage } from "./xstate-inspection-relay.ts"

test("served discovery page embeds executable browser code", () => {
  const html = inspectionRelayPage("fixture-token")
  const script = /<script>([\s\S]+?)<\/script>/.exec(html)?.[1]
  expect(script).toBeDefined()
  // Compile the exact JavaScript delivered to the browser; malformed escaped HTML left the
  // whole catalog stuck in Loading and prevented the Stately WebSocket from opening.
  expect(() => new Function(script!)).not.toThrow()
})
