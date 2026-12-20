import type { SystemOneQuestion } from "../../planning/decision/system-one.ts"

export type SystemOneStudyCase = {
  id: string
  kind: "binary" | "choice" | "score"
  state: string
  question: SystemOneQuestion
  oracle: {
    expected: string
    useful: readonly string[]
    rationale: string
  }
}

export type SystemOneStudyRoute =
  | {
      kind: "local-d1"
      providerID: "local"
      modelID: "d1-omni-2b"
      variant?: never
      price?: never
    }
  | {
      kind: "opencode-go"
      providerID: "opencode-go"
      modelID: string
      variant?: string
      catalogCost?: readonly ModelCatalogCost[]
    }

export type ModelCatalogCost = {
  tier?: { type: "context"; size: number }
  input: number
  output: number
  cache: { read: number; write: number }
}

export type SystemOneStudyAnswer = {
  label: string
  probabilities: Record<string, number>
  confidence: number | null
}

export type SystemOneStudyAttempt = {
  caseID: string
  repetition: number
  route: SystemOneStudyRoute
  outcome: "answered" | "unsupported" | "malformed" | "error"
  /** Null when a route was unavailable before a native inference request was issued. */
  elapsedMs: number | null
  usage: {
    inputTokens: number | null
    outputTokens: number | null
  }
  answer?: SystemOneStudyAnswer
  failure?: { name: string; code: string | null; message: string }
}

export type SystemOneStudyResult = {
  startedAt: string
  corpus: {
    id: string
    revision: number
    sha256: string
    cases: number
    protocol: "native-system-one-typed-question"
  }
  repetitions: number
  routeSelection: {
    source: "OpenCode model.list({ types: ['decision'] })"
    goProviderID: "opencode-go"
    selectedRoutes: SystemOneStudyRoute[]
    unsupported: { providerID: string; modelID: string; reason: string }[]
    catalogError?: string
  }
  attempts: SystemOneStudyAttempt[]
}
