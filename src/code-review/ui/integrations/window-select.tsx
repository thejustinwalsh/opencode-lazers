import { createEffect, For, on } from "solid-js"

/**
 * A listbox over a bounded database window. Moving past an edge by key, wheel or scroll bar shows
 * the next window; the list then starts at the edge it entered from.
 */
export function IntegrationWindowSelect(props: {
  label: string
  options: Array<{ value: string; label: string }>
  value: string
  change(value: string): void
  slide(direction: number): void
}) {
  let select!: HTMLSelectElement
  let asked = 0
  // Replacing the options can move the scroll position; that scroll is not the reader's.
  let settling = false
  const slide = (direction: number) => {
    asked = direction
    props.slide(direction)
  }
  const atEnd = () => select.scrollTop + select.clientHeight >= select.scrollHeight - 1
  const atStart = () => select.scrollTop <= 0
  createEffect(
    on(
      () => props.options.map((option) => option.value).join("\n"),
      () => {
        settling = true
        select.value = props.value
        if (asked) select.scrollTop = asked > 0 ? 0 : select.scrollHeight
        asked = 0
        requestAnimationFrame(() => (settling = false))
      },
      { defer: true },
    ),
  )
  return (
    <label>
      <span>{props.label}</span>
      <select
        ref={select}
        aria-label={props.label}
        class="lz-review-integration-window"
        size={5}
        value={props.value}
        onChange={(event) => props.change(event.currentTarget.value)}
        onKeyDown={(event) => {
          const list = event.currentTarget
          if (event.key === "ArrowDown" && list.selectedIndex === list.options.length - 1) slide(1)
          if (event.key === "ArrowUp" && list.selectedIndex <= 0) slide(-1)
        }}
        onWheel={(event) => {
          if (event.deltaY > 0 && atEnd()) slide(1)
          else if (event.deltaY < 0 && atStart()) slide(-1)
        }}
        onScroll={() => {
          if (settling) return
          if (atEnd()) slide(1)
          else if (atStart()) slide(-1)
        }}
      >
        <For each={props.options}>
          {(option) => <option value={option.value}>{option.label}</option>}
        </For>
      </select>
    </label>
  )
}
