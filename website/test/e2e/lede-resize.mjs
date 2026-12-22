/**
 * One-shot Chromium geometry regression against a built website, without a server.
 * PLAYWRIGHT_CORE=/absolute/path/to/playwright-core/index.mjs \
 *   bun website/test/e2e/lede-resize.mjs website/dist .cache/lede-resize
 * Requests are fulfilled from the build; external requests are refused. This is
 * local responsive-layout evidence, not deployed-site or external-link evidence.
 */
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve, sep } from "node:path"

if (!process.env.PLAYWRIGHT_CORE) throw new Error("Set PLAYWRIGHT_CORE to an installed Playwright")
const { chromium } = await import(process.env.PLAYWRIGHT_CORE)
const root = resolve(process.argv[2] ?? "website/dist")
const out = resolve(process.argv[3] ?? ".cache/lede-resize")
await mkdir(out, { recursive: true })
const browser = await chromium.launch({ channel: "chromium", headless: true })
const observations = []
try {
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion,
    })
    const errors = []
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url())
      const path = resolve(root, `.${url.pathname === "/" ? "/index.html" : url.pathname}`)
      if (url.hostname !== "lazers-qualification.localhost" || !path.startsWith(root + sep)) {
        await route.abort()
        return
      }
      const file = Bun.file(path)
      if (!(await file.exists())) {
        errors.push(`missing asset: ${url.pathname}`)
        await route.abort()
        return
      }
      await route.fulfill({ body: Buffer.from(await file.arrayBuffer()), contentType: file.type })
    })
    const page = await context.newPage()
    page.on("pageerror", (error) => errors.push(error.message))
    await page.goto("https://lazers-qualification.localhost/")
    async function measure(label) {
      await page.waitForFunction(() => {
        const source = [...document.querySelectorAll("#top p")].find((p) =>
          p.hasAttribute("data-cover-lede"),
        )
        const spans = source?.nextElementSibling?.children
        if (!spans || spans.length < 2) return false
        return (
          Math.abs(
            parseFloat(spans[1].style.top) - parseFloat(getComputedStyle(source).lineHeight),
          ) < 0.15
        )
      })
      await page.evaluate(() => document.fonts.ready)
      const result = await page.evaluate(() => {
        const source = [...document.querySelectorAll("#top p")].find((p) =>
          p.hasAttribute("data-cover-lede"),
        )
        const rect = (element) => {
          const { left, right, top, bottom } = element.getBoundingClientRect()
          return { left, right, top, bottom }
        }
        const copy = [...document.querySelectorAll('[aria-label="LAZERS features"] a')].map(
          (a) => ({
            name: a.getAttribute("href"),
            ...rect(a.children[1]),
          }),
        )
        const spans = [...source.nextElementSibling.children].map((span) => ({
          text: span.textContent,
          offset: parseFloat(span.style.top),
          ...rect(span),
        }))
        const overlaps = spans.flatMap((span, index) =>
          copy
            .filter(
              (b) =>
                span.left < b.right &&
                span.right > b.left &&
                span.top < b.bottom &&
                span.bottom > b.top,
            )
            .map((b) => ({ line: index, copy: b.name })),
        )
        const style = getComputedStyle(source)
        return {
          fontSize: style.fontSize,
          lineHeight: style.lineHeight,
          spans,
          copy,
          overlaps,
          installTop: rect(
            document.querySelector('#top a[href="#install"] svg').parentElement.parentElement,
          ).top,
          viewport: innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
        }
      })
      observations.push({ reducedMotion, label, ...result })
      assert.ok(
        result.copy.some((item) => item.name === "#changes"),
        "missing Semantics link",
      )
      if (result.viewport >= 900)
        assert.ok(
          result.copy.every((item) => item.bottom < result.installTop),
          label + " overlaps Install",
        )
      assert.deepEqual(result.overlaps, [], `${reducedMotion}/${label}: adjacent copy overlaps`)
      assert.ok(
        result.scrollWidth <= result.viewport,
        `${reducedMotion}/${label}: horizontal overflow`,
      )
      await page.screenshot({
        path: resolve(out, `${reducedMotion}-${label}.png`),
        fullPage: false,
      })
      return result
    }
    await measure("fresh-1280")
    await page.setViewportSize({ width: 1440, height: 1000 })
    const resized = await measure("resized-1440")
    await page.reload()
    const fresh = await measure("fresh-1440")
    assert.deepEqual(
      resized.spans.map(({ text, offset }) => [text, offset]),
      fresh.spans.map(({ text, offset }) => [text, offset]),
      `${reducedMotion}: no-reload layout must match fresh layout`,
    )
    await page.setViewportSize({ width: 900, height: 600 })
    await measure("compact-900")
    await page.setViewportSize({ width: 390, height: 844 })
    await measure("resized-390")
    await page.reload()
    await measure("fresh-390")
    assert.deepEqual(errors, [])
    await context.close()
  }
} finally {
  await writeFile(resolve(out, "observations.json"), JSON.stringify(observations, null, 2))
  await browser.close()
}
console.log(`Passed ${observations.length} lede geometry cases; observations in ${out}`)
