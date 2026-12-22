// Run after the Rune website build. Serve the built assets only inside Chromium.
// PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs node test/e2e/first-frame.mjs <output-dir>
import assert from "node:assert/strict"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { resolve, sep } from "node:path"

const { chromium } = await import(process.env.PLAYWRIGHT_CORE)
const out = resolve(process.argv[2])
const root = resolve("dist")
const stories = resolve(root, "demo/stories")
await mkdir(out, { recursive: true })
const browser = await chromium.launch({ channel: "chrome" })
try {
  for (const deviceScaleFactor of [1, 2]) {
    for (const reduced of [false, true]) {
      const page = await browser.newPage({
        deviceScaleFactor,
        colorScheme: "light",
        reducedMotion: reduced ? "reduce" : "no-preference",
      })
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url())
        const path = resolve(root, "." + url.pathname)
        if (url.origin !== "https://demo.localhost" || !path.startsWith(root + sep))
          return route.abort()
        if (url.pathname === "/capture")
          return route.fulfill({
            contentType: "text/html",
            body: "<style>body{margin:0}iframe{display:block;border:0;color-scheme:dark}</style><iframe></iframe>",
          })
        return route.fulfill({ path })
      })
      await page.goto("https://demo.localhost/capture")
      await page.evaluate(() => {
        window.messages = []
        window.addEventListener("message", (e) => {
          if (e.data?.demo) window.messages.push(e.data)
        })
        document.querySelector("iframe").src = "/demo/index.html#shared"
      })
      await page.waitForFunction(() => window.messages.some((m) => m.type === "listening"))
      const iframe = page.locator("iframe")
      for (const file of [
        "hero.json",
        ...(await readdir(stories)).filter((f) => f.endsWith(".rune.json")),
      ]) {
        const { panel, id, size, chapters } = JSON.parse(
          await readFile(resolve(stories, file), "utf8"),
        )
        await page.setViewportSize(size)
        await iframe.evaluate(
          (el, { id, size }) => {
            el.width = size.width
            el.height = size.height
            window.messages = []
            el.contentWindow.postMessage({ demo: true, type: "show", story: id }, location.origin)
          },
          { id, size },
        )
        await page.waitForFunction(
          (id) => window.messages.some((m) => m.type === "ready" && m.story === id),
          id,
        )
        const name =
          panel + (reduced ? "-final" : "") + "-dark" + (deviceScaleFactor === 2 ? "@2x" : "")
        const opening = reduced ? chapters.at(-1) : chapters[0]
        const image = await page.screenshot()
        // Run with a light OS preference so a system-themed canvas fails here.
        const dark = await page.evaluate(async (encoded) => {
          const img = new Image()
          img.src = "data:image/png;base64," + encoded
          await img.decode()
          const ctx = document.createElement("canvas").getContext("2d")
          ctx.drawImage(img, 0, 0, 1, 1)
          return ctx.getImageData(0, 0, 1, 1).data[1] < 100
        }, image.toString("base64"))
        assert.ok(dark, name + " rendered light")
        await writeFile(resolve(out, name + ".png"), image)
        assert.deepEqual(
          await page.evaluate(() =>
            window.messages.filter((m) => m.type === "chapter").map((m) => m.name),
          ),
          [opening.name],
        )
        await iframe.evaluate((el) =>
          el.contentWindow.postMessage({ demo: true, type: "pause" }, location.origin),
        )
      }
      await page.close()
    }
    console.log(deviceScaleFactor)
  }
} finally {
  await browser.close()
}
