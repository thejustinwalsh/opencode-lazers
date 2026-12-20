#!/usr/bin/env bun

export {}

const inspectorOrigin = "https://stately.ai"
const bufferLimit = 200
const history: string[] = []
const bridge = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Stately Inspector</title>
  <style>html,body,iframe{margin:0;width:100%;height:100%;border:0;overflow:hidden}</style>
</head>
<body>
  <iframe id="inspector" title="Stately Inspector" src="${inspectorOrigin}/inspect"></iframe>
  <script>
    const iframe = document.getElementById('inspector');
    const origin = ${JSON.stringify(inspectorOrigin)};
    const buffer = [];
    let connected = false;
    function forward(event) { iframe.contentWindow.postMessage(event, origin); }
    window.addEventListener('message', (event) => {
      if (event.source !== iframe.contentWindow || event.origin !== origin || event.data?.type !== '@statelyai.connected') return;
      connected = true;
      buffer.splice(0).forEach(forward);
    });
    const endpoint = new URL('/', window.location.href);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(endpoint);
    socket.onmessage = ({data}) => {
      const event = JSON.parse(data);
      if (connected) forward(event);
      else {
        buffer.push(event);
        if (buffer.length > ${bufferLimit}) buffer.shift();
      }
    };
  </script>
</body>
</html>`

// Keep the legacy Stately inspector protocol: relay inspection messages to existing viewers and
// replay a bounded history to a viewer that connects after the producer. The bridge dials the
// same origin, so a browser accessing a proxied or remote relay never dials its own loopback.
const server = Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 8080),
  fetch(request, server) {
    if (new URL(request.url).pathname !== "/") return new Response("Not found", { status: 404 })
    if (server.upgrade(request)) return
    return new Response(bridge, { headers: { "content-type": "text/html; charset=utf-8" } })
  },
  websocket: {
    open(socket) {
      socket.subscribe("inspection")
      for (const event of history) socket.send(event)
    },
    message(socket, message) {
      const event = typeof message === "string" ? message : message.toString()
      history.push(event)
      if (history.length > bufferLimit) history.shift()
      socket.publish("inspection", event)
    },
  },
})
const bridgeURL = process.env.PORTLESS_URL ?? server.url.href
const relayURL = new URL(bridgeURL)
relayURL.protocol = relayURL.protocol === "https:" ? "wss:" : "ws:"
console.log(`Visualiser bridge: ${bridgeURL}`)
console.log(`Stately visualiser: ${inspectorOrigin}/inspect`)
console.log(`Watcher WebSocket: ${relayURL.href}`)
console.log(
  `Watch a task from a LAZERS checkout: bun scripts/xstate-inspect-task.ts --relay-url ${relayURL.href} --task PROJ-20`,
)
const stop = () => server.stop(true)
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
