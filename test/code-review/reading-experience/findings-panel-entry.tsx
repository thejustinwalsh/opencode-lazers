import { render } from "solid-js/web"
import { PanelContext } from "../../../node_modules/@opencode/plugin/dist/gui/internal.js"
import { ReviewPanel } from "../../../src/code-review/ui/panel.tsx"
import type { ReviewRequest } from "../../../src/code-review/ui/model/anchor.ts"
import type { ReviewView } from "../../../src/code-review/ui/state.ts"
import { createReactiveStore, createTestUI } from "../../models-panel/fixtures/dom-host.ts"

function mountFindings(input: {
  client: { rpc(contract: unknown): unknown }
  projectDirectory: string
  taskID: string
  request: ReviewRequest
}) {
  const { projectDirectory, taskID, request } = input
  // Happy DOM has no layout engine; Pierre still needs a measured viewport.
  const measure = HTMLElement.prototype.getBoundingClientRect
  HTMLElement.prototype.getBoundingClientRect = function () {
    return this.classList.contains("lz-review-scroller")
      ? new DOMRect(0, 0, 960, 700)
      : measure.call(this)
  }
  const store = createReactiveStore({
    projects: {
      [projectDirectory]: { taskID, request } as ReviewView,
    },
  })
  const lifetime = new AbortController()
  const context = {
    id: "findings-fixture",
    stores: { reviewView: () => store },
    ui: {
      ...createTestUI(),
      Code: (props: { content: string }) => <pre>{props.content}</pre>,
      Select: (props: { label: string }) => <select aria-label={props.label} />,
    },
    signal: lifetime.signal,
    appearance: { mode: () => "dark", font: () => "monospace" },
  }
  const session = {
    id: "ses_review",
    location: {},
    directory: projectDirectory,
    server: {
      id: "fixture",
      client: {
        rpc: input.client.rpc.bind(input.client),
        project: { list: async () => [{ id: "project", canonical: projectDirectory }] },
      },
    },
  }
  const dispose = render(
    () => (
      <PanelContext.Provider value={{ visible: () => true } as never}>
        <ReviewPanel
          ctx={context as never}
          session={session as never}
          tab={{} as never}
          screen={{} as never}
          openers={{ openTask() {}, openTasks() {} }}
        />
      </PanelContext.Provider>
    ),
    document.body,
  )
  return {
    dispose() {
      lifetime.abort()
      dispose()
      HTMLElement.prototype.getBoundingClientRect = measure
    },
    updateReadingPosition(topPath: string) {
      store.update((draft) => {
        draft.projects[projectDirectory] = { ...draft.projects[projectDirectory]!, topPath }
      })
    },
  }
}

Object.assign(window, { mountFindings })
