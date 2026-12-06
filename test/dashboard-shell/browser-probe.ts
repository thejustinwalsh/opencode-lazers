import { chromeExecutable } from "../chrome-executable.ts"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const result = await build({
  configFile: false,
  plugins: [solid()],
  logLevel: "error",
  resolve: { conditions: ["module", "browser", "development|production"] },
  define: {
    "process.env.NODE_ENV": '"production"',
    __LAZERS_RADAR_WORKER_SOURCE__: '""',
  },
  build: {
    write: false,
    minify: false,
    lib: {
      entry: process.argv.includes("--live")
        ? fileURLToPath(new URL("../dashboard-ui/browser-entry.tsx", import.meta.url))
        : fileURLToPath(new URL("./render-entry.tsx", import.meta.url)),
      name: "Probe",
      formats: ["iife"],
    },
  },
})
const outputs = Array.isArray(result) ? result : [result]
const code = outputs
  .flatMap((item) => ("output" in item ? item.output : []))
  .filter((item) => item.type === "chunk")
  .map((item) => item.code)
  .join("\n")
const host = await readFile(new URL("./native-dialog.css", import.meta.url), "utf8")
const theme = await readFile("website/demo/src/theme.css", "utf8")
const screenshotMode = Boolean(process.env.DASHBOARD_SCREENSHOTS)
const baseline =
  screenshotMode && Boolean(process.env.DASHBOARD_BEFORE_SCREENSHOTS)
    ? await Bun.$`git show 11c3e4eddb4188f270d901941ad823f2b4354541:src/dashboard/style.css`.text()
    : ""
const viewports = [
  [1280, 800],
  [1920, 1080],
  [360, 640],
  [800, 400],
  [360, 400],
] as const

function fixture(width: number, height: number, css: string) {
  const inner = `<!doctype html><html><head><meta charset="utf-8"><style>${theme}\n${host}
    *{box-sizing:border-box}
    body{margin:0;--v2-background-bg-base:#171720;--v2-background-bg-layer-01:#171720;
      --v2-text-text-base:var(--text-strong);--v2-text-text-muted:var(--text-weak);
      --v2-icon-icon-muted:var(--text-base)}
    p{margin:0}
    button{padding:0;border:0;background:transparent;font:inherit;color:inherit}
    .min-h-0{min-height:0}.flex-1{flex:1}.overflow-y-auto{overflow-y:auto}
    .px-4{padding-inline:16px}.pb-4{padding-bottom:16px}
    #standard-header{height:36px;display:flex;align-items:center;padding:0 16px;
      background:#252530;color:#eee;border-bottom:1px solid #444;font:13px sans-serif}
    </style></head><body><header id="standard-header">OpenCode　 /　 Project</header><div id="other-root"></div><div id="dashboard-root"></div>
    ${css ? `<script type="text/plain" id="dashboard-baseline-css">${css}</script>` : ""}
    <script>${code.replaceAll("</script", "<\\/script")}</script></body></html>`
  const srcdoc = inner.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
  // Headless Chrome clamps its top-level window on macOS. The iframe sets the exact viewport.
  return `<!doctype html><body style="margin:0"><iframe data-width="${width}" data-height="${height}"
    style="display:block;border:0;width:${width}px;height:${height}px" srcdoc="${srcdoc}"></iframe></body>`
}

async function runProbe(dir: string, width: number, height: number, css: string) {
  const name = `${css ? "reconstructed-before" : "after"}-${width}x${height}`
  const path = join(dir, "probe.html")
  const screenshot = join(dir, `${name}.png`)
  await Bun.write(path, fixture(width, height, css))
  const child = Bun.spawn(
    [
      chromeExecutable(),
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      `--user-data-dir=${join(dir, name)}`,
      `--window-size=${Math.max(width, 500)},${height}`,
      "--virtual-time-budget=3000",
      ...(screenshotMode ? [`--screenshot=${screenshot}`] : []),
      "--dump-dom",
      `file://${path}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [html, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const data = html
    .match(/data-probe="([^"]+)"/)?.[1]
    ?.replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&")
  if (status || !data) throw new Error(`${name}: Chrome ${status}: ${stderr}\n${html.slice(-1000)}`)
  const measured = JSON.parse(data)
  if (measured.error) throw new Error(`${name}: ${measured.error}`)
  console.log(JSON.stringify(measured))
  if (screenshotMode) {
    const target = resolve(`test/dashboard-shell/${name}.png`)
    if (width < 500) {
      await Bun.$`magick ${screenshot} -crop ${`${width}x${height}+0+0`} +repage ${target}`.quiet()
    } else {
      await copyFile(screenshot, target)
    }
  }
}

const dir = await mkdtemp(join(tmpdir(), "lz-dashboard-probe-"))
try {
  for (const [width, height] of viewports) {
    if (baseline) await runProbe(dir, width, height, baseline)
    await runProbe(dir, width, height, "")
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
