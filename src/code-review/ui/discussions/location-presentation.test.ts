import { expect, test } from "bun:test"
import type { CodeReviewAnchorLocation } from "../../discussions/contract.ts"
import { discussionLocationPresentation } from "./location-presentation.ts"

const located = { status: "located" } as CodeReviewAnchorLocation

test("discussion locations distinguish original, relocated, and unresolved anchors", () => {
  expect(
    discussionLocationPresentation({
      location: located,
      loading: false,
      pinnedComparisonID: "comparison",
      selectedComparisonID: "comparison",
    }),
  ).toEqual({ message: "Original pinned location.", canNavigate: true })
  expect(
    discussionLocationPresentation({
      location: located,
      loading: false,
      pinnedComparisonID: "older",
      selectedComparisonID: "newer",
    }),
  ).toMatchObject({
    canNavigate: true,
    message: expect.stringContaining("original anchor remains unchanged"),
  })
  for (const status of ["ambiguous", "outdated", "unavailable"] as const) {
    expect(
      discussionLocationPresentation({
        location: { status },
        loading: false,
        pinnedComparisonID: "older",
        selectedComparisonID: "newer",
      }),
    ).toMatchObject({ canNavigate: false, message: expect.any(String) })
  }
})

test("loading takes precedence over a previously located anchor", () => {
  expect(
    discussionLocationPresentation({
      location: located,
      loading: true,
      pinnedComparisonID: "older",
      selectedComparisonID: "newer",
    }),
  ).toEqual({
    message: "Checking the pinned source against this comparison…",
    canNavigate: false,
  })
})
