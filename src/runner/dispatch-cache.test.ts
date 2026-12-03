import { expect, test } from "bun:test"
import { cacheFamily, setArchitectRetention } from "./dispatch-cache.ts"

test("extended retention follows the actual route", () => {
  const url = new URL("https://api.openai.com/v1/responses")
  expect(cacheFamily("openai", "gpt-6.2-sol", url)).toBe("responses")
  expect(cacheFamily("openai", "gpt-5.5", url)).toBeUndefined()
  expect(
    cacheFamily("openai", "gpt-6.2-sol", new URL("https://example.org/v1/responses")),
  ).toBeUndefined()
  const body: Record<string, unknown> = { prompt_cache_options: { mode: "explicit" } }
  setArchitectRetention(body, "responses")
  expect(body.prompt_cache_options).toEqual({ mode: "explicit", ttl: "12h" })
})

test("Claude extends native cache breakpoints without editing user tool arguments", () => {
  const marker = () => ({ type: "ephemeral", ttl: "5m" })
  const tool = { type: "tool_use", input: { cache_control: marker() } }
  const message = { type: "text", text: "context", cache_control: marker() }
  const body = { messages: [{ content: [tool, message] }] }
  setArchitectRetention(body, "claude")
  expect(message.cache_control.ttl).toBe("1h")
  expect(tool.input.cache_control.ttl).toBe("5m")
  expect(body).not.toHaveProperty("cache_control")
})
