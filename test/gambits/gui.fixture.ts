import { createRoot, createSignal } from "solid-js"
import { createGambitController } from "../../src/gambits/gui-controller.ts"

export function mountController(rpc: {
  read(input: { sessionID: string }, options: { signal: AbortSignal }): Promise<unknown>
  initialize(): Promise<unknown>
}) {
  return createRoot((dispose) => {
    const makeSession = (id: string) => ({
      id,
      location: { directory: `/${id}` },
      server: { id: "server", client: { rpc: () => rpc } },
    })
    const [session, setSession] = createSignal(makeSession("a"))
    const controller = createGambitController({
      signal: new AbortController().signal,
      sessions: { current: session },
    } as never)
    return { controller, dispose, switchSession: (id: string) => setSession(makeSession(id)) }
  })
}
