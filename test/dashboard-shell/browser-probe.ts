import { build } from "vite"
import solid from "vite-plugin-solid"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Pinned OpenCode 2.4.2 dialog.css and Ui.Dialog's exact slot hierarchy.
const result = await build({
  configFile: false,
  plugins: [solid()],
  logLevel: "error",
  resolve: { conditions: ["module", "browser", "development|production"] },
  define: { "process.env.NODE_ENV": '"production"' },
  build: {
    write: false,
    minify: false,
    lib: {
      entry: fileURLToPath(new URL("./render-entry.tsx", import.meta.url)),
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
const dir = await mkdtemp(join(tmpdir(), "lz-dashboard-probe-"))
const wrapper = (
  id: string,
  contents: string,
) => `<div data-component="dialog-v2" data-size="x-large" id="${id}">
  <div data-slot="dialog-container"><div data-slot="dialog-content" role="dialog">
  <div data-slot="dialog-header"><div data-slot="dialog-title-group">
  <div data-slot="dialog-title">LAZERS Dashboard</div><div data-slot="dialog-description">Layout preview · sample data, not live activity</div>
  </div><button data-slot="dialog-close-button" aria-label="Close">×</button></div>
  <div data-slot="dialog-body"><div data-scrollable class="scrollable" ${id === "dashboard" ? 'id="dashboard-root"' : ""}>${contents}</div></div></div></div></div>`
try {
  const viewports: [number, number][] = [
    [1280, 800],
    [1920, 1080],
    [360, 640],
    [800, 400],
  ]
  for (const [width, height] of viewports) {
    for (const before of [true, false]) {
      const legacy = before
        ? `<style>
        [data-component="dialog-v2"]:has(.lazers-dashboard) [data-slot="dialog-container"] { --dialog-height:min(calc(100vh - 96px),680px);width:min(calc(100vw - 32px),880px) }
        [data-component="dialog-v2"]:has(.lazers-dashboard) [data-slot="dialog-container"] [data-slot="dialog-content"] [data-slot="dialog-header"] {align-items:flex-start;padding:16px}
        [data-component="dialog-v2"]:has(.lazers-dashboard) [data-slot="dialog-container"] [data-slot="dialog-content"] [data-slot="dialog-header"] [data-slot="dialog-title-group"] {flex-direction:column;align-items:flex-start;gap:4px}
        .lazers-dashboard-split {height:min(440px,65vh)}
        </style>`
        : ""
      const inner = `<!doctype html><html><head><style>${theme}\n${host}
        *{box-sizing:border-box}body{margin:0;--v2-background-bg-base:#171720;--v2-background-bg-layer-01:#171720}.scrollable{min-height:0;flex:1;overflow-y:auto;padding:0 16px 16px}
        </style></head><body>${wrapper("other", "Other dialog")}${wrapper("dashboard", "")}
        <script>${code.replaceAll("</script", "<\\/script")}</script>${legacy}
        <script>
        const d=document.querySelector('#dashboard [data-slot="dialog-container"]');
        const other=document.querySelector('#other [data-slot="dialog-container"]');
        const h=document.querySelector('#dashboard [data-slot="dialog-header"]');
        const split=document.querySelector('.lazers-dashboard-split');
        const body=document.querySelector('#dashboard [data-scrollable]');
        const regions=[...document.querySelectorAll('.lazers-dashboard-region')];
        const rect=e=>e.getBoundingClientRect();
        const r=rect(d), s=rect(split), b=rect(body), o=rect(other);
        const errors=[];
        if(!${before}) {
          if(Math.abs(r.width-(innerWidth-32))>1 || Math.abs(r.height-(innerHeight-32))>1) errors.push('modal bounds');
          if(rect(h).height>44) errors.push('header');
          if(Math.abs(s.height-(b.height-16))>2) errors.push('pane fill');
          if(s.height<innerHeight-120 || regions.length!==2 || regions.some(e=>rect(e).height<100 || rect(e).width<100)) errors.push('collapsed panes');
          if(!split.textContent.includes('Radar') || !split.textContent.includes('Tasks')) errors.push('missing pane content');
          const close=rect(document.querySelector('#dashboard [data-slot="dialog-close-button"]'));
          if(close.left<r.left || close.right>r.right || close.top<r.top || close.bottom>r.bottom) errors.push('close unreachable');
          if(r.left<0||r.top<0||r.right>innerWidth||r.bottom>innerHeight) errors.push('outside overflow');
          if(Math.abs(o.width-Math.min(innerWidth-32,880))>1 || Math.abs(o.height-Math.min(innerHeight-96,680))>1) errors.push('isolation');
          const frame=window.frameElement;
          frame.style.width=(innerWidth+80)+'px';
          if(Math.abs(rect(d).width-(innerWidth-32))>1) errors.push('resize');
          frame.style.width=${width}+'px';
          const dashboard=document.querySelector('#dashboard');
          dashboard.remove();
          if(Math.abs(rect(other).width-Math.min(innerWidth-32,880))>1) errors.push('isolation after close');
          document.body.append(dashboard);
        }
        parent.document.body.dataset.probe=JSON.stringify({errors,width:innerWidth,height:innerHeight,modal:[r.width,r.height],header:rect(h).height,split:s.height,body:b.height});
        </script></body></html>`
      const path = join(dir, "probe.html")
      const srcdoc = inner.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
      await Bun.write(
        path,
        `<body style="margin:0"><iframe style="border:0;width:${width}px;height:${height}px" srcdoc="${srcdoc}"></iframe></body>`,
      )
      const child = Bun.spawn(
        [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "--headless=new",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-gpu",
          `--user-data-dir=${join(dir, `profile-${width}-${before}`)}`,
          `--window-size=${Math.max(width, 500)},${height}`,
          "--virtual-time-budget=3000",
          `--screenshot=${process.env.DASHBOARD_SCREENSHOTS ? resolve(`test/dashboard-shell/${before ? "before" : "after"}-${width}x${height}.png`) : join(dir, "screenshot.png")}`,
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
      if (status || !data) throw new Error(`Chrome ${status}: ${stderr}\n${html.slice(-1000)}`)
      const measured = JSON.parse(data)
      console.log(JSON.stringify(measured))
      if (measured.errors.length) throw new Error(measured.errors.join(", "))
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
