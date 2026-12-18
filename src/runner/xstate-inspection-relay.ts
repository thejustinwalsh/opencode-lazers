const statelyOrigin = "https://stately.ai"
const tokenBytes = 24

export type InspectionDefinition = {
  id: string
  config: unknown
}

export type InspectionInstance = {
  id: string
  machineID: string
  value: string
  context?: Record<string, unknown>
}

export type InspectionCatalog = {
  definitions: readonly InspectionDefinition[]
  instances: readonly InspectionInstance[]
  limitPerMachinePerProject?: number
}

export type InspectionRelayOptions = {
  catalog: () => InspectionCatalog
  onFirstViewer?: () => void
  onLastViewer?: () => void
  replay: () => readonly string[]
}

export type InspectionRelay = {
  /** Tokenized browser URL. Opening it discovers every registered machine. */
  url: string
  /** Broadcast one serialized Stately inspection message to active viewers. */
  publish(message: string): void
  /** Stop the listener and close every viewer connection. */
  close(): void
}

type RelaySocket = {
  send(message: string): unknown
  close(code?: number, reason?: string): unknown
}

const token = () => {
  const bytes = new Uint8Array(tokenBytes)
  crypto.getRandomValues(bytes)
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

const tokenFromRequest = (request: Request) => {
  const url = new URL(request.url)
  const queryToken = url.searchParams.get("token")
  if (queryToken) return queryToken
  const header = request.headers.get("authorization")
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined
}

const authorized = (request: Request, expectedToken: string) =>
  tokenFromRequest(request) === expectedToken

const safeConfig = (config: unknown) => {
  try {
    const serialized = JSON.stringify(config)
    return serialized === undefined ? {} : JSON.parse(serialized)
  } catch {
    return {}
  }
}

const catalogForBrowser = (catalog: InspectionCatalog) => ({
  definitions: catalog.definitions.map(({ id, config }) => ({ id, config: safeConfig(config) })),
  instances: catalog.instances.map(({ id, machineID, value }) => ({ id, machineID, value })),
  limitPerMachinePerProject: catalog.limitPerMachinePerProject,
})

export function inspectionRelayPage(tokenValue: string) {
  const escapedToken = tokenValue.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>LAZERS · State machines</title>
  <style>
    :root { color-scheme: dark; font: 14px/1.4 ui-sans-serif,system-ui,sans-serif; background:#111214; color:#e9e9eb; }
    * { box-sizing:border-box; }
    body { margin:0; min-height:100vh; display:grid; grid-template-rows:auto 1fr; background:#111214; }
    header { padding:18px 24px 14px; border-bottom:1px solid #2d2e33; display:flex; align-items:baseline; gap:12px; }
    h1 { font-size:16px; font-weight:600; margin:0; letter-spacing:.01em; }
    #summary { color:#989aa3; font-size:12px; }
    .window { color:#777983; font-size:11px; margin-left:auto; }
    main { display:grid; grid-template-columns:minmax(260px,360px) minmax(0,1fr); min-height:0; }
    #catalog { overflow:auto; padding:16px; border-right:1px solid #2d2e33; }
    .machine { width:100%; text-align:left; padding:10px 12px; margin-bottom:6px; border:1px solid transparent; border-radius:6px; background:#17181b; color:inherit; cursor:pointer; font:inherit; }
    .machine:hover { background:#1e2025; } .machine[aria-pressed="true"] { border-color:#7d9cf6; background:#1e2536; }
    .machine:focus-visible { outline:2px solid #7d9cf6; outline-offset:2px; }
    .machine-name { overflow-wrap:anywhere; }
    details { margin:6px 0 12px; color:#989aa3; } pre { max-height:300px; overflow:auto; font-size:11px; }
    .machine-name { font-weight:600; color:#f3f3f5; }
    .machine-meta { color:#989aa3; font-size:12px; margin-top:5px; }
    .state { color:#a9c4ff; font-family:ui-monospace,SFMono-Regular,monospace; }
    #viewer { min-width:0; min-height:0; background:#0d0e10; }
    iframe { display:block; width:100%; height:100%; min-height:520px; border:0; }
    .empty { color:#989aa3; padding:12px 0; }
    @media (max-width: 720px) { main { grid-template-columns:1fr; grid-template-rows:auto minmax(420px,1fr); } #catalog { max-height:38vh; border-right:0; border-bottom:1px solid #2d2e33; } }
  </style>
</head>
<body>
  <header><h1>LAZERS · State machines</h1><span id="summary">Discovering…</span><span id="window" class="window">Bounded observation · live while this page is open</span></header>
  <main><section id="catalog" aria-live="polite"><div class="empty">Loading machine catalog…</div></section>
    <section id="viewer"><iframe id="stately" title="Stately state machine inspector" referrerpolicy="no-referrer" src="${statelyOrigin}/inspect?rightPanel=actors"></iframe></section>
  </main>
  <script>
    const token = "${escapedToken}";
    const catalog = document.getElementById("catalog");
    const summary = document.getElementById("summary");
    const iframe = document.getElementById("stately");
    const origin = '${statelyOrigin}';
    let connected = false, selected = null, current = {definitions:[],instances:[]};
    const actors = new Map(), snapshots = new Map();
    const forward = message => {
      if (connected && (!selected || actors.get(message.sessionId)?.name === selected))
        iframe.contentWindow.postMessage(message, origin);
    };
    function replay() {
      for (const actor of actors.values()) forward(actor);
      for (const snapshot of snapshots.values()) forward(snapshot);
    }
    window.addEventListener('message', event => {
      if (event.source !== iframe.contentWindow || event.origin !== origin || event.data?.type !== '@statelyai.connected') return;
      if (!connected) { connected = true; replay(); }
    });
    const escapeHTML = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
    function render(payload) {
      current = payload;
      const definitions = payload.definitions ?? [];
      const instances = payload.instances ?? [];
      const ids = new Set(instances.map(instance => instance.id));
      for (const id of actors.keys()) if (!ids.has(id)) { actors.delete(id); snapshots.delete(id); }
      const byMachine = new Map();
      for (const instance of instances) {
        if (!byMachine.has(instance.machineID)) byMachine.set(instance.machineID, []);
        byMachine.get(instance.machineID).push(instance);
      }
      summary.textContent = definitions.length + ' definitions · ' + instances.length + ' persisted instances';
      if (payload.limitPerMachinePerProject) document.getElementById("window").textContent = "Up to " + payload.limitPerMachinePerProject + " instances per machine per project";
      const row = (id, title, meta) => '<button class="machine" data-machine="' + escapeHTML(id) + '" aria-pressed="' + String(selected === (id || null)) + '"><div class="machine-name">' + escapeHTML(title) + '</div><div class="machine-meta">' + meta + '</div></button>';
      catalog.innerHTML = row('', 'All machines', instances.length + ' observed instances') + definitions.map(definition => {
        const observed = byMachine.get(definition.id) ?? [];
        const states = new Map();
        for (const instance of observed) states.set(instance.value, (states.get(instance.value) ?? 0) + 1);
        const statuses = [...states].map(([state, count]) => '<span class="state">' + escapeHTML(state) + '</span> ' + count).join(' · ');
        const meta = observed.length ? observed.length + ' observed · ' + statuses : 'Definition available · no observed instances';
        const details = selected === definition.id ? '<details><summary>Machine definition</summary><pre>' + escapeHTML(JSON.stringify(definition.config, null, 2)) + '</pre></details>' : '';
        return row(definition.id, definition.id, meta) + details;
      }).join('');
    }
    catalog.addEventListener('click', event => {
      const control = event.target.closest('button[data-machine]');
      if (!control) return;
      const next = control.dataset.machine || null;
      if (next === selected) return;
      selected = next;
      connected = false;
      iframe.src = origin + '/inspect?rightPanel=actors';
      render(current);
    });
    let refreshVersion = 0;
    async function refresh() {
      const requested = ++refreshVersion;
      const response = await fetch('/machines?token=' + encodeURIComponent(token), { cache: 'no-store' });
      if (!response.ok) throw new Error("Catalog unavailable");
      const data = await response.json(); if (requested === refreshVersion) render(data);
    }
    const endpoint = new URL(window.location.href);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(endpoint);
    const showError = () => { summary.textContent = 'Machine catalog unavailable'; };
    socket.addEventListener('open', () => refresh().catch(showError));
    socket.addEventListener('close', () => { summary.textContent = "Developer inspector disconnected"; });
    socket.addEventListener('message', event => {
      try {
        const message = JSON.parse(event.data);
        if (message?.type === 'lazers.catalog') { refresh().catch(showError); return; }
        if (message.type === '@xstate.actor') actors.set(message.sessionId, message);
        if (message.type === '@xstate.snapshot') snapshots.set(message.sessionId, message);
        forward(message);
      } catch {}
    });
    refresh().catch(showError);
  </script>
</body>
</html>`
}

/** Start a tokenized, read-only Stately discovery relay. Network is created only when called. */
export function startInspectionRelay(options: InspectionRelayOptions): InspectionRelay {
  const expectedToken = token()
  const viewers = new Set<RelaySocket>()
  let closed = false

  const host = process.env.LAZERS_DEVELOPER_HOST ?? "127.0.0.1"
  const configuredPort = process.env.LAZERS_DEVELOPER_PORT
  const port = configuredPort === undefined ? 0 : Number(configuredPort)
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error("LAZERS_DEVELOPER_PORT must be an integer from 0 through 65535")

  const configuredOrigin = process.env.LAZERS_DEVELOPER_URL
    ? new URL(process.env.LAZERS_DEVELOPER_URL)
    : undefined
  if (
    configuredOrigin &&
    ((configuredOrigin.protocol !== "https:" && configuredOrigin.protocol !== "http:") ||
      configuredOrigin.pathname !== "/")
  )
    throw new Error("LAZERS_DEVELOPER_URL must be an HTTP(S) origin")

  const server = Bun.serve<{ token: string }>({
    hostname: host,
    port,
    fetch(request, instance) {
      const requestURL = new URL(request.url)
      if (!authorized(request, expectedToken)) return new Response("Unauthorized", { status: 401 })
      if (requestURL.pathname === "/machines")
        return Response.json(catalogForBrowser(options.catalog()), {
          headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
        })
      if (requestURL.pathname !== "/") return new Response("Not found", { status: 404 })
      if (instance.upgrade(request, { data: { token: expectedToken } })) return
      return new Response(inspectionRelayPage(expectedToken), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      })
    },
    websocket: {
      open(socket) {
        const viewer = socket as unknown as RelaySocket
        if (viewers.size === 0) options.onFirstViewer?.()
        if (closed) {
          viewer.close(1011, "inspection unavailable")
          return
        }
        viewers.add(viewer)
        // The manager owns the current actor/snapshot replay. Do not synthesize actors from
        // definitions: Stately should only show persisted runtime instances.
        for (const message of options.replay()) viewer.send(message)
      },
      message() {
        // This endpoint is deliberately read-only. Producers call publish() through the manager;
        // browsers and Stately cannot inject events into the runtime.
      },
      close(socket) {
        viewers.delete(socket as unknown as RelaySocket)
        if (viewers.size === 0) options.onLastViewer?.()
      },
    },
  })

  const base = configuredOrigin ?? server.url
  base.search = `?token=${encodeURIComponent(expectedToken)}`

  return {
    url: base.href,
    publish(message) {
      if (closed) return
      const hadViewers = viewers.size > 0
      for (const viewer of viewers) {
        try {
          viewer.send(message)
        } catch {
          viewers.delete(viewer)
        }
      }
      if (hadViewers && !viewers.size) options.onLastViewer?.()
    },
    close() {
      if (closed) return
      closed = true
      for (const viewer of viewers) viewer.close(1000, "relay stopped")
      viewers.clear()
      server.stop(true)
    },
  }
}
