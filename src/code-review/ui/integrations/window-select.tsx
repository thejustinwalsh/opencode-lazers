import { For } from "solid-js"

/** A bounded listbox advances its database window when navigation reaches an edge. */
export function IntegrationWindowSelect(props: {
  label: string
  options: Array<{ value: string; label: string }>
  value: string
  change(value: string): void
  slide(direction: number): void
}) {
  return (
    <label>
      <span>{props.label}</span>
      <select
        aria-label={props.label}
        size={5}
        value={props.value}
        style={{ "max-width": "22rem" }}
        onChange={(event) => props.change(event.currentTarget.value)}
        onKeyDown={(event) => {
          const select = event.currentTarget
          if (event.key === "ArrowDown" && select.selectedIndex === select.options.length - 1)
            props.slide(1)
          if (event.key === "ArrowUp" && select.selectedIndex === 0) props.slide(-1)
        }}
        onScroll={(event) => {
          const select = event.currentTarget
          if (select.scrollTop + select.clientHeight >= select.scrollHeight - 1) props.slide(1)
          else if (select.scrollTop <= 0) props.slide(-1)
        }}
      >
        <For each={props.options}>
          {(option) => <option value={option.value}>{option.label}</option>}
        </For>
      </select>
    </label>
  )
}
