import type { ReviewFinding } from "../../findings/contract.ts"

export function findingAnnotationButton(finding: ReviewFinding, show: () => void) {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "lz-review-section-button"
  button.textContent = `${finding.provider} · ${finding.rule}`
  button.title = finding.summary
  button.setAttribute("aria-label", `Review finding: ${finding.summary}`)
  button.addEventListener("click", show)
  return button
}
