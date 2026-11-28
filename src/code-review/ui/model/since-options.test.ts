import { describe, expect, test } from "bun:test"
import type { CodeReviewReviewedBaseline } from "../../contract.ts"
import type { Revision } from "./request.ts"
import { sinceBaseChoices, sinceBaseRequest, sinceHeadChoices } from "./since-options.ts"

const attempt = (id: string, number: number): Revision =>
  ({
    attemptID: id,
    attemptNumber: number,
    artifactRevision: `${number}`,
  }) as Revision
const baseline = {
  comparisonID: "a".repeat(64),
  identity: { attemptID: "attempt-1" },
  reviewedAt: 1,
} as unknown as CodeReviewReviewedBaseline

describe("since comparison choices", () => {
  test("lists only earlier attempts and keeps an unavailable selected baseline visible", () => {
    expect(
      sinceBaseChoices({
        request: { mode: "since", headAttemptID: "attempt-2", baseAttemptID: "missing" },
        baselines: [baseline],
        revisions: [attempt("attempt-1", 1), attempt("attempt-2", 2)],
        attempts: [
          { value: "attempt-1", label: "Attempt 1" },
          { value: "attempt-2", label: "Attempt 2" },
        ],
      }),
    ).toEqual([
      {
        value: `comparison:${baseline.comparisonID}`,
        label: expect.stringContaining("Reviewed"),
      },
      { value: "attempt:attempt-1", label: "Attempt 1" },
      { value: "attempt:missing", label: "Previously selected baseline" },
    ])
  })

  test("does not restore a head attempt that predates its selected baseline", () => {
    const revisions = [attempt("attempt-1", 1), attempt("attempt-2", 2)]
    expect(
      sinceHeadChoices({
        request: {
          mode: "since",
          baseAttemptID: "attempt-2",
          headAttemptID: "attempt-1",
        },
        baselines: [],
        revisions,
        attempts: [
          { value: "attempt-1", label: "Attempt 1" },
          { value: "attempt-2", label: "Attempt 2" },
        ],
      }),
    ).toEqual([])
  })

  test("preserves a valid head when choosing a reviewed baseline", () => {
    expect(
      sinceBaseRequest({
        value: `comparison:${baseline.comparisonID}`,
        request: { mode: "since", headAttemptID: "attempt-2" },
        baselines: [baseline],
        revisions: [attempt("attempt-1", 1), attempt("attempt-2", 2)],
      }),
    ).toEqual({
      mode: "since",
      baseComparisonID: baseline.comparisonID,
      headAttemptID: "attempt-2",
    })
    expect(
      sinceBaseRequest({
        value: "attempt:attempt-2",
        request: { mode: "since", headAttemptID: "attempt-2" },
        baselines: [],
        revisions: [attempt("attempt-2", 2)],
      }),
    ).toBeUndefined()
  })

  test("uses the implicit latest head when listing and choosing a baseline", () => {
    const latestBaseline = {
      ...baseline,
      comparisonID: "b".repeat(64),
      identity: { attemptID: "attempt-2" },
    } as unknown as CodeReviewReviewedBaseline
    const revisions = [attempt("attempt-1", 1), attempt("attempt-2", 2)]
    const request = { mode: "since" as const, baseAttemptID: "attempt-1" }
    expect(
      sinceBaseChoices({
        request,
        baselines: [baseline, latestBaseline],
        revisions,
        attempts: [
          { value: "attempt-1", label: "Attempt 1" },
          { value: "attempt-2", label: "Attempt 2" },
        ],
        implicitHeadAttemptID: "attempt-2",
      }).map((choice) => choice.value),
    ).toEqual([`comparison:${baseline.comparisonID}`, "attempt:attempt-1"])
    expect(
      sinceBaseRequest({
        value: "attempt:attempt-2",
        request: { mode: "since" },
        baselines: [],
        revisions,
        implicitHeadAttemptID: "attempt-2",
      }),
    ).toBeUndefined()
    expect(
      sinceBaseRequest({
        value: "attempt:attempt-1",
        request: { mode: "since" },
        baselines: [],
        revisions,
        implicitHeadAttemptID: "attempt-2",
      }),
    ).toEqual({ mode: "since", baseAttemptID: "attempt-1" })
  })

  test("waits for an implicit head before offering or accepting a baseline", () => {
    const revisions = [attempt("attempt-1", 1)]
    expect(
      sinceBaseChoices({
        request: { mode: "since" },
        baselines: [baseline],
        revisions,
        attempts: [{ value: "attempt-1", label: "Attempt 1" }],
        implicitHeadAttemptID: null,
      }),
    ).toEqual([])
    expect(
      sinceBaseRequest({
        value: "attempt:attempt-1",
        request: { mode: "since" },
        baselines: [],
        revisions,
        implicitHeadAttemptID: null,
      }),
    ).toBeUndefined()
  })
})
