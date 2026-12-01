import { expect, test } from "bun:test"
import {
  DEFAULT_MODEL_KEEP_ALIVE_MS,
  FeaturePolicy,
  FeatureSettings,
  NEVER_UNLOAD_MS,
  RUNTIME_SETTINGS_INITIAL,
  defaultFeatures,
  featureEnabled,
  usesGPU,
} from "./features.ts"

test("audio preferences survive the upgrade from local decision and text settings", async () => {
  const saved = FeatureSettings.parse({
    enabled: true,
    questions: true,
    decisions: true,
    review: true,
    dictation: false,
    readAloud: true,
  })
  expect(saved).toEqual({ enabled: true, dictation: false, readAloud: true })
  expect(usesGPU(saved)).toBe(true)
  expect(featureEnabled(saved, "dictation")).toBe(false)
  expect(usesGPU({ ...saved, enabled: false })).toBe(false)
  expect(usesGPU({ ...saved, readAloud: false })).toBe(false)
})

test("concurrent partial settings writes preserve each other; failed persistence does not apply a toggle", async () => {
  let fail = false
  const applied: boolean[] = []
  const policy = new FeaturePolicy(
    defaultFeatures(true),
    async () => {
      await Promise.resolve()
      if (fail) throw Error("Storage unavailable")
    },
    (value) => applied.push(value.enabled),
  )
  await Promise.all([
    policy.configure({ dictation: false }),
    policy.configure({ readAloud: false }),
  ])
  expect(policy.read().dictation).toBe(false)
  expect(policy.read().readAloud).toBe(false)
  fail = true
  await expect(policy.configure({ enabled: false })).rejects.toThrow("Storage unavailable")
  expect(policy.read().enabled).toBe(true)
  expect(applied).toEqual([true, true])
  expect(() => policy.configure({ unknown: true })).toThrow()
  fail = false
  await policy.configure({ enabled: false })
  expect(policy.read().enabled).toBe(false)
})

test("resident weights have a finite default idle timeout inside the settings range", () => {
  // Chat plus decision weights are about 2.2 GB; "never unload" must be a choice, not the default.
  expect(DEFAULT_MODEL_KEEP_ALIVE_MS).toBeGreaterThan(0)
  expect(DEFAULT_MODEL_KEEP_ALIVE_MS).toBeLessThanOrEqual(86_400_000)
})

test("a user who never chose gets the 15 minute idle unload; an explicit Always stays available", async () => {
  expect(RUNTIME_SETTINGS_INITIAL.keepAliveMs).toBe(15 * 60_000)
  // Always is the one negative value, and the settings list still offers it.
  expect(NEVER_UNLOAD_MS).toBe(-1)
  const source = await Bun.file(new URL("../gui.tsx", import.meta.url)).text()
  expect(source).toContain("RUNTIME_SETTINGS_INITIAL,")
  expect(source).not.toContain("{ keepAliveMs: NEVER_UNLOAD_MS }")
  expect(source).toContain('{ value: String(NEVER_UNLOAD_MS), label: "Always" }')
})
