import { renderInspectionGraph, type InspectionGraph } from "./xstate-inspection-graph.ts"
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
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LAZERS · State machines</title>
<style>
  :root { color-scheme:dark; font:14px/1.4 ui-sans-serif,system-ui,sans-serif; background:#111214; color:#e9e9eb; }
  * { box-sizing:border-box; } body { margin:0; height:100vh; display:grid; grid-template-rows:auto 1fr; }
  header { display:flex; align-items:baseline; padding:16px 22px; gap:12px; border-bottom:1px solid #2d2e33; }
  h1 { font-size:16px; font-weight:600; margin:0; } #summary,.muted { color:#989aa3; font-size:12px; }
  #connection { margin-left:auto; font-size:12px; color:#989aa3; } #connection.live { color:#92d7ae; }
  main { display:grid; grid-template-columns:minmax(240px,300px) minmax(0,1fr); min-height:0; }
  #catalog { overflow:auto; padding:12px; border-right:1px solid #2d2e33; }
  .machine { width:100%; text-align:left; padding:9px 12px; margin-bottom:4px; border:1px solid transparent; border-radius:5px; background:#17181b; color:inherit; cursor:pointer; font:inherit; }
  .machine:hover { background:#1e2025; } .machine[aria-pressed="true"] { border-color:#7d9cf6; background:#1e2536; }
  .machine-name { font-size:13px; font-weight:550; } .machine-meta { color:#989aa3; font-size:11px; margin-top:3px; }
  .state { color:#a9c4ff; font-family:ui-monospace,SFMono-Regular,monospace; }
  #viewer { min-width:0; min-height:0; display:grid; grid-template-rows:auto minmax(200px,1fr) minmax(100px,17vh); }
  .toolbar { display:flex; gap:10px; align-items:center; flex-wrap:wrap; padding:12px 18px; border-bottom:1px solid #2d2e33; }
  .toolbar h2 { margin:0; font-size:14px; font-weight:600; } .toolbar select { max-width:min(420px,100%); }
  .toolbar button,select { font:inherit; padding:5px 8px; background:#1e2025; color:inherit; border:1px solid #3b3e46; border-radius:5px; }
  #current-state { margin-left:auto; color:#a9c4ff; font-family:ui-monospace,SFMono-Regular,monospace; }
  #diagram { overflow:auto; padding:12px; background:#131417; }
  #diagram svg { display:block; width:100%; height:100%; max-width:none; }
  #diagram .node { opacity:.85; } #diagram .edge { opacity:.05; } #diagram .edge text { opacity:0; } #diagram.show-all .edge { opacity:.7; } #diagram.show-all .edge text,#diagram .edge.outgoing text,#diagram .edge.observed text { opacity:1; }
  #diagram .edge.outgoing { opacity:.83; } #diagram .edge.observed { opacity:1; }
  #diagram .node.active { opacity:1; } #diagram .node.active path,#diagram .node.active polygon { fill:#273b60; stroke:#93b3ff; stroke-width:2.5; }
  #diagram .edge.observed path { stroke:#8bb9ff; stroke-width:2; } #diagram .edge.observed polygon { fill:#8bb9ff; stroke:#8bb9ff; } #diagram .edge.observed text { fill:#bfd5ff; }
  #timeline { overflow:auto; border-top:1px solid #2d2e33; padding:12px 18px; } #timeline h3 { font-size:12px; margin:0 0 10px; color:#a4a7b0; }
  .transition { display:flex; gap:14px; align-items:baseline; padding:6px 0; border-bottom:1px solid #26282d; font-size:12px; } .transition time { color:#989aa3; } .transition strong { color:#bcd1ff; }
  @media(max-width:780px) { main { grid-template-columns:1fr; grid-template-rows:minmax(80px,30vh) 1fr; } #catalog { border-bottom:1px solid #2d2e33; } }
</style>
</head>
<body>
<header><h1>LAZERS · State machines</h1><span id="summary">Discovering…</span><span id="connection">Connecting…</span></header>
<main><section id="catalog" aria-label="Discovered machines"></section>
<section id="viewer"><div class="toolbar"><h2 id="machine-title">State chart</h2><select id="instance" aria-label="Observed instance"></select><button id="all-edges" aria-pressed="false">All edges</button><button id="zoom-in" aria-label="Zoom in">+</button><button id="zoom-out" aria-label="Zoom out">−</button><button id="fit">Fit</button><span id="current-state"></span></div><div id="diagram" aria-label="State chart">Loading machine graph…</div><section id="timeline" aria-label="Live transitions"><h3>Live transitions</h3><div id="history" class="muted">Waiting for a committed transition…</div></section></section></main>
<script>
const token = ${JSON.stringify(tokenValue)};
const byId = id => document.getElementById(id);
const catalog = byId('catalog'), diagram = byId('diagram'), instance = byId('instance');
let current = {definitions:[],instances:[]}, selected, selectedActor, graph, revision = 0, zoom = 100;
const snapshots = new Map(), history = [], graphs = new Map();
const escapeHTML = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const query = path => path + '?token=' + encodeURIComponent(token);
function renderCatalog() {
  const {definitions,instances} = current;
  byId('summary').textContent = definitions.length + ' definitions · ' + instances.length + ' persisted instances';
  catalog.innerHTML = definitions.map(def => {
    const rows = instances.filter(row => row.machineID === def.id), counts = new Map();
    for (const row of rows) counts.set(row.value,(counts.get(row.value)||0)+1);
    const meta = rows.length ? rows.length + ' observed · ' + [...counts].map(([state,n])=>'<span class="state">'+escapeHTML(state)+'</span> '+n).join(' · ') : 'No observed instances';
    return '<button class="machine" data-machine="'+escapeHTML(def.id)+'" aria-pressed="'+String(selected===def.id)+'"><div class="machine-name">'+escapeHTML(def.id)+'</div><div class="machine-meta">'+meta+'</div></button>';
  }).join('');
}
function renderInstances() {
  const rows = current.instances.filter(row => row.machineID === selected);
  if (!rows.some(row => row.id === selectedActor)) selectedActor = rows[0]?.id;
  const options = rows.map(row => '<option value="'+escapeHTML(row.id)+'">'+escapeHTML(row.id)+' · '+escapeHTML(snapshots.get(row.id) ?? row.value)+'</option>').join('');
  if (instance.dataset.options !== options) { instance.innerHTML = options || '<option>No persisted instances</option>'; instance.dataset.options = options; }
  instance.disabled = !rows.length;
  if (selectedActor) instance.value = selectedActor;
}
function renderState() {
  const row = current.instances.find(row => row.id === selectedActor);
  const state = snapshots.get(selectedActor) ?? row?.value;
  byId('current-state').textContent = state || 'Definition only';
  const latest = history.find(edge => edge.id === selectedActor);
  if (graph) {
    for (const node of graph.nodes) byId(node.id)?.classList.toggle('active',node.value === state);
    for (const edge of graph.edges) {
      const element = byId(edge.id);
      element?.classList.toggle('outgoing',edge.from === state);
      element?.classList.toggle('observed',!!latest && latest.from === edge.from && latest.to === edge.to && edge.events.includes(latest.event));
    }
  }
  const events = history.filter(edge => edge.id === selectedActor).slice(0,40);
  byId('history').innerHTML = events.length ? events.map(edge => '<div class="transition"><time>'+escapeHTML(edge.time)+'</time><span>'+escapeHTML(edge.from || 'Unknown')+' → '+escapeHTML(edge.to)+'</span><strong>'+escapeHTML(edge.event)+'</strong></div>').join('') : 'Waiting for a committed transition…';
}
async function selectMachine(id) {
  if (!id) return;
  selected = id; selectedActor = undefined; graph = undefined; zoom = 100;
  byId('machine-title').textContent = id; renderCatalog(); renderInstances(); renderState();
  diagram.textContent = 'Rendering state chart…';
  const request = ++revision;
  try {
    if (!graphs.has(id)) {
      const response = await fetch(query('/graph')+'&machine='+encodeURIComponent(id));
      if (!response.ok) throw Error(await response.text());
      graphs.set(id,await response.json());
    }
    if (request !== revision) return;
    graph = graphs.get(id);
    const svg = new DOMParser().parseFromString(graph.svg,'image/svg+xml').documentElement;
    if (svg.localName !== 'svg') throw Error('Graphviz returned an invalid diagram');
    diagram.replaceChildren(document.importNode(svg,true)); renderState();
  } catch(error) { if (request === revision) diagram.textContent = error.message; }
}
catalog.addEventListener('click',event => { const button=event.target.closest('button[data-machine]'); if(button && button.dataset.machine !== selected) void selectMachine(button.dataset.machine); });
instance.addEventListener('change',()=>{selectedActor=instance.value;renderState();});
byId('all-edges').addEventListener('click',event=>{const enabled=diagram.classList.toggle('show-all');event.currentTarget.setAttribute('aria-pressed',String(enabled));});
function resize(delta) { zoom=Math.max(40,Math.min(300,zoom+delta)); const svg=diagram.querySelector('svg'); if(svg) {svg.style.width=zoom+'%';svg.style.height=zoom+'%';} }
byId('zoom-in').addEventListener('click',()=>resize(25)); byId('zoom-out').addEventListener('click',()=>resize(-25)); byId('fit').addEventListener('click',()=>resize(100-zoom));
let refreshVersion = 0;
async function refresh() {
  const version=++refreshVersion, response=await fetch(query('/machines'),{cache:'no-store'});
  if(!response.ok) throw Error('Catalog unavailable');
  const data=await response.json(); if(version!==refreshVersion) return;
  current=data;
  const ids=new Set(data.instances.map(row=>row.id)); for(const id of snapshots.keys()) if(!ids.has(id)) snapshots.delete(id);
  if (!selected) { void selectMachine(data.definitions.find(def => data.instances.some(row=>row.machineID===def.id))?.id ?? data.definitions[0]?.id); return; }
  renderCatalog(); renderInstances(); renderState();
}
const endpoint=new URL(location.href); endpoint.protocol=endpoint.protocol==='https:'?'wss:':'ws:';
const socket=new WebSocket(endpoint);
const showError=()=>{byId('summary').textContent='Machine catalog unavailable';};
socket.addEventListener('open',()=>{byId('connection').textContent='Live · local';byId('connection').classList.add('live');refresh().catch(showError);});
socket.addEventListener('close',()=>{byId('connection').textContent='Disconnected';byId('connection').classList.remove('live');});
socket.addEventListener('message',event=>{
  const message=JSON.parse(event.data);
  if(message.type==='lazers.catalog') { refresh().catch(showError); return; }
  if(message.type==='lazers.transition') {
    history.unshift({...message,time:new Date().toLocaleTimeString()}); if(history.length>500) history.pop();
    if(message.id===selectedActor) renderState();
  }
  if(message.type==='@xstate.snapshot' && typeof message.snapshot?.value==='string') { snapshots.set(message.sessionId,message.snapshot.value); if(message.sessionId===selectedActor) {renderInstances(); renderState();} }
});
refresh().catch(showError);
</script></body></html>`
}

/** Start a tokenized, read-only Stately discovery relay. Network is created only when called. */
export function startInspectionRelay(options: InspectionRelayOptions): InspectionRelay {
  const expectedToken = token()
  const viewers = new Set<RelaySocket>()
  let closed = false
  const graphs = new Map<string, Promise<InspectionGraph>>()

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
    async fetch(request, instance) {
      const requestURL = new URL(request.url)
      if (!authorized(request, expectedToken)) return new Response("Unauthorized", { status: 401 })
      if (requestURL.pathname === "/machines")
        return Response.json(catalogForBrowser(options.catalog()), {
          headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
        })
      if (requestURL.pathname === "/graph") {
        const id = requestURL.searchParams.get("machine") ?? ""
        const definition = options.catalog().definitions.find((candidate) => candidate.id === id)
        if (!definition) return new Response("Unknown machine", { status: 404 })
        try {
          let graph = graphs.get(id)
          if (!graph) {
            graph = renderInspectionGraph(definition.config)
            graphs.set(id, graph)
          }
          return Response.json(await graph, {
            headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
          })
        } catch (error) {
          graphs.delete(id)
          return new Response(error instanceof Error ? error.message : String(error), {
            status: 503,
          })
        }
      }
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
