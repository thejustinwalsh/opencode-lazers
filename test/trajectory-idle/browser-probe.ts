import { chromeExecutable } from "../chrome-executable.ts"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { messageRows } from "../../src/streams/sources/trajectory-host.ts"
import { ORIGIN, MINUTE, idleMessages, rawTranscript, sessionID } from "./fixture.ts"

// One-shot file:// probe: no project server, host service, private API, or Desktop reload.
const fixture = {
  "tasks.schedule": [
    {
      task_id: "t",
      reference: "LZ-313",
      title: "Truthful idle",
      objective: "Compress only proven inactivity",
      status: "accepted",
      node_state: "accepted",
      plan_state: "accepted",
      plan_id: "p",
    },
  ],
  "trajectory.attempts": [
    {
      id: "a",
      task_id: "t",
      plan_id: "p",
      number: 1,
      session_id: sessionID,
      state: "accepted",
      started_at: ORIGIN,
      last_event_at: ORIGIN + 10 * MINUTE,
    },
  ],
  "trajectory.events": [
    {
      ref: "call:c1",
      kind: "tool",
      message_id: "m1",
      call_id: "c1",
      at: ORIGIN,
      completed_at: ORIGIN + 100,
      tool: "Read",
      status: "completed",
      session_id: sessionID,
      attempt_id: "a",
    },
    {
      ref: "call:c2",
      kind: "tool",
      message_id: "m2",
      call_id: "c2",
      at: ORIGIN + 9 * MINUTE,
      completed_at: ORIGIN + 9 * MINUTE + 100,
      tool: "Edit",
      status: "completed",
      session_id: sessionID,
      attempt_id: "a",
    },
    {
      ref: "tr:end",
      kind: "transition",
      at: ORIGIN + 10 * MINUTE,
      attempt_id: "a",
      event: "ACCEPT",
      to_state: "accepted",
    },
  ].map((row) => ({ ...row, sort_at: row.at, sort_key: row.ref, plan_id: "p" })),
  "trajectory.transcript": idleMessages().flatMap((message, i, messages) =>
    messageRows(message, i, messages[i + 1]).map(rawTranscript),
  ),
}
const dir = await mkdtemp(join(tmpdir(), "lz-idle-browser-"))
try {
  const result = await build({
    configFile: false,
    plugins: [solid()],
    logLevel: "error",
    resolve: { conditions: ["module", "browser", "development|production"] },
    define: { IDLE_PROBE_FIXTURE: JSON.stringify(fixture), "process.env.NODE_ENV": '"production"' },
    build: {
      write: false,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("./browser-entry.ts", import.meta.url)),
        name: "IdleProbe",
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
  const theme = await readFile("website/demo/src/theme.css", "utf8")
  const path = join(dir, "probe.html")
  const page = `<!doctype html><html><head><meta charset="utf-8"><style>${theme}
    body{margin:0}#app{height:100vh;display:flex;flex-direction:column;overflow:hidden}
    </style></head><body><main id="app"></main><script>${code.replaceAll("</script", "<\\/script")}</script></body></html>`
  const evidence = resolve("design/reviews/trajectory-idle")
  await mkdir(evidence, { recursive: true })
  for (const width of [360, 1280]) {
    // macOS headless Chrome clamps its top-level window to 500px. A same-origin iframe exercises
    // an exact 360px viewport instead of silently calling that clamp a mobile-width result.
    const srcdoc = page.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    await Bun.write(
      path,
      `<body style="margin:0;background:#14131c"><iframe
      style="border:0;width:${width}px;height:900px" srcdoc="${srcdoc}"></iframe></body>`,
    )
    const command = [
      chromeExecutable(),
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      `--user-data-dir=${join(dir, `chrome-${width}`)}`,
      `--window-size=${width},900`,
      "--virtual-time-budget=10000",
      `--screenshot=${join(evidence, `viewport-${width}.png`)}`,
      "--dump-dom",
      `file://${path}`,
    ]
    const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" })
    const [html, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const match = html
      .match(/data-probe="([^"]+)"/)?.[1]
      ?.replaceAll("&quot;", '"')
      .replaceAll("&amp;", "&")
    if (code !== 0 || !match) throw new Error(`Chrome ${code}: ${stderr}\n${html.slice(-1500)}`)
    const measured = JSON.parse(match)
    console.log(JSON.stringify(measured))
    if (measured.result !== "pass") throw new Error(measured.error)
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
