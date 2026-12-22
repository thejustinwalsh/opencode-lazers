import type story from "../../stories/review"

// Accessible text alternative for browsers without the Rune playground.
export function mount(root: HTMLElement, data: () => typeof story.initial) {
  const details = document.createElement("details")
  const title = document.createElement("summary")
  const content = document.createElement("pre")
  details.style.padding = "16px"
  content.style.whiteSpace = "pre-wrap"
  details.append(title, content)
  root.append(details)
  function changed() {
    const { comparison, impact, expand } = data()
    title.textContent = comparison.taskReference + " · " + comparison.taskTitle
    const signature = impact.sections[0]!
    content.textContent = [
      "baseSymbol" in signature && signature.baseSymbol.signature,
      signature.headSymbol.signature,
      ...impact.graph.relations.map((edge) => edge.callerName + " → " + edge.targetName),
    ].join("\n\n")
    details.open = Boolean(expand)
  }
  changed()
  return { changed, dispose: () => details.remove() }
}
