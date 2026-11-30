import type { UiDialogProps } from "@opencode/plugin/gui"

/** Pinned OpenCode 2.4.2 slots. This fixture does not implement Kobalte focus management. */
export function NativeDialog(props: UiDialogProps & { id: string; close: () => void }) {
  return (
    <div id={props.id} data-component="dialog-v2" data-size={props.size}>
      <div data-slot="dialog-container">
        <div
          data-slot="dialog-content"
          role="dialog"
          aria-label={props.title}
          aria-describedby={`${props.id}-description`}
          on:keydown={(event) => {
            if (event.key === "Escape") props.close()
          }}
        >
          <div data-slot="dialog-header">
            <div data-slot="dialog-title-group">
              <h2 data-slot="dialog-title">{props.title}</h2>
              <p id={`${props.id}-description`} data-slot="dialog-description">
                {props.description}
              </p>
            </div>
            <button
              type="button"
              data-slot="dialog-close-button"
              aria-label="Close"
              onClick={props.close}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M12.4446 3.55469L3.55566 12.4436M3.55566 3.55469L12.4446 12.4436"
                  stroke="currentColor"
                  stroke-linejoin="round"
                />
              </svg>
            </button>
          </div>
          <div data-slot="dialog-body" class="min-h-0">
            <div data-scrollable class="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
              {props.children}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
