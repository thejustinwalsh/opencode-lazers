import { render } from "solid-js/web"
import { SelectedProject } from "../../src/settings/selected-project.tsx"
import { projectSetupColumns } from "../../src/streams/sources/projects-ref.ts"
import { frameSize, writeFrame } from "../../src/streams/frame.ts"

export function mountSelectedProject(root: HTMLElement, summary: Record<string, unknown>) {
  let seq = 0
  const frame = () => {
    const cells = [Object.keys(projectSetupColumns).map((key) => summary[key] ?? null)]
    const bytes = new Uint8Array(frameSize(projectSetupColumns, cells))
    writeFrame(
      bytes.buffer,
      0,
      projectSetupColumns,
      { revision: ++seq, count: 1, before: 0, after: 0 },
      cells,
    )
    return { seq, data: btoa(String.fromCharCode(...bytes)) }
  }
  const rpc = {
    setupStatus: async () => ({ ok: true, key: "project-key", code: "PRJ" }),
    open: async () => frame(),
    read: async () => frame(),
    close: async () => ({}),
    touch: async () => ({ alive: true }),
    events: {
      subscribe: (_name: string, options: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) =>
            options.signal.addEventListener("abort", () => resolve(), { once: true }),
          )
        },
      }),
    },
  }
  const client = {
    rpc: () => rpc,
    project: { list: async () => [{ id: "p", canonical: "/canonical" }] },
  }
  const session = {
    id: "s",
    server: { id: "server", client },
    location: { directory: "/canonical.worktrees/worker" },
  }
  const ctx = { signal: new AbortController().signal }
  return render(() => <SelectedProject ctx={ctx as never} session={session as never} />, root)
}
