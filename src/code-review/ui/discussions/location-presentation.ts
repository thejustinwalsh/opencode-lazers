import type { CodeReviewAnchorLocation } from "../../discussions/contract.ts"

export type DiscussionLocationPresentation = {
  message: string | undefined
  canNavigate: boolean
}

export function discussionLocationPresentation(input: {
  location?: CodeReviewAnchorLocation
  loading: boolean
  pinnedComparisonID: string
  selectedComparisonID: string
}): DiscussionLocationPresentation {
  if (input.loading)
    return { message: "Checking the pinned source against this comparison…", canNavigate: false }
  switch (input.location?.status) {
    case "located":
      return {
        message:
          input.pinnedComparisonID === input.selectedComparisonID
            ? "Original pinned location."
            : "The server located this anchor in the selected comparison; the original anchor remains unchanged.",
        canNavigate: true,
      }
    case "ambiguous":
      return {
        message: "No unique evidence-backed location was found. The original anchor is unchanged.",
        canNavigate: false,
      }
    case "outdated":
      return {
        message: "No exact-text relocation evidence was found. The original anchor is unchanged.",
        canNavigate: false,
      }
    case "unavailable":
      return {
        message: "The pinned comparison or source is unavailable. No location was applied.",
        canNavigate: false,
      }
    default:
      return { message: undefined, canNavigate: false }
  }
}
