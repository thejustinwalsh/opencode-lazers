import { createHash } from "node:crypto"
import type { SystemOneQuestion } from "../../planning/decision/system-one.ts"
import type { SystemOneStudyCase } from "./contract.ts"

const binaryQuestion: SystemOneQuestion = {
  type: "noul",
  instructions: "Does the request require changing persistent application data or its schema?",
  criteria: {
    true: "yes, persistent application data or its schema must change",
    false: "no, persistent application data and its schema stay unchanged",
  },
}

const workstreamQuestion: SystemOneQuestion = {
  type: "choice",
  instructions: "Which workstream is the primary owner of the requested change?",
  criteria: {
    storage: "persistent data, database schema, or migrations",
    routing: "provider, model, or request dispatch behavior",
    "user-interface": "visible controls, layout, or interaction",
    tests: "test-only coverage with no product behavior change",
  },
}

const changeCountQuestion: SystemOneQuestion = {
  type: "score",
  instructions: "How many distinct code areas does the request explicitly require changing?",
  criteria: [
    "0 — no implementation change",
    "1 — exactly one code area",
    "2 — exactly two code areas",
    "3 — three or more code areas",
  ],
}

const mutableCorpus: SystemOneStudyCase[] = [
  {
    id: "binary-sqlite-preference",
    kind: "binary",
    state:
      "Add a notification preference saved per user in SQLite. Include the schema migration so it survives restart.",
    question: binaryQuestion,
    oracle: {
      expected: "yes",
      useful: ["yes"],
      rationale: "The request explicitly adds persisted user data and a migration.",
    },
  },
  {
    id: "binary-volatile-preview",
    kind: "binary",
    state:
      "Add a browser-only preview flag. It should reset on refresh; do not add settings or storage.",
    question: binaryQuestion,
    oracle: {
      expected: "no",
      useful: ["no"],
      rationale: "The request explicitly excludes persistence and storage.",
    },
  },
  {
    id: "binary-readme-typo",
    kind: "binary",
    state: "Correct the spelling of one heading in README.md. Do not change code or saved data.",
    question: binaryQuestion,
    oracle: {
      expected: "no",
      useful: ["no"],
      rationale: "The only requested change is documentation text.",
    },
  },
  {
    id: "binary-schema-column",
    kind: "binary",
    state: "Add a last_seen_at column to the accounts table and migrate existing rows.",
    question: binaryQuestion,
    oracle: {
      expected: "yes",
      useful: ["yes"],
      rationale: "A database column and migration are explicitly required.",
    },
  },
  {
    id: "binary-memory-only-test",
    kind: "binary",
    state:
      "Add a unit test using an in-memory fake repository. Do not alter the application schema or persistence behavior.",
    question: binaryQuestion,
    oracle: {
      expected: "no",
      useful: ["no"],
      rationale: "The requested fixture is isolated to tests; product persistence is unchanged.",
    },
  },
  {
    id: "binary-export-archive",
    kind: "binary",
    state:
      "Save each generated export to the user's account history so it remains available later.",
    question: binaryQuestion,
    oracle: {
      expected: "yes",
      useful: ["yes"],
      rationale: "Retaining account history requires persistent application data.",
    },
  },
  {
    id: "choice-persisted-setting",
    kind: "choice",
    state:
      "Store the selected notification interval in the existing SQLite settings table. No interface changes are requested.",
    question: workstreamQuestion,
    oracle: {
      expected: "storage",
      useful: ["storage"],
      rationale: "The only product behavior requested is persistent storage.",
    },
  },
  {
    id: "choice-request-routing",
    kind: "choice",
    state:
      "Send decision requests to the selected provider and model, preserving the configured model variant.",
    question: workstreamQuestion,
    oracle: {
      expected: "routing",
      useful: ["routing"],
      rationale: "The request changes model selection and request dispatch.",
    },
  },
  {
    id: "choice-settings-control",
    kind: "choice",
    state:
      "Add a keyboard-accessible toggle to the Settings panel and show its current enabled state.",
    question: workstreamQuestion,
    oracle: {
      expected: "user-interface",
      useful: ["user-interface"],
      rationale: "The request is limited to visible controls and interaction.",
    },
  },
  {
    id: "choice-regression-only",
    kind: "choice",
    state:
      "Add a regression test for the already-fixed timeout path. Do not change runtime behavior.",
    question: workstreamQuestion,
    oracle: {
      expected: "tests",
      useful: ["tests"],
      rationale: "The requested deliverable is test coverage only.",
    },
  },
  {
    id: "choice-storage-and-settings",
    kind: "choice",
    state:
      "Persist the chosen notification interval in SQLite and add a Settings control for changing it.",
    question: workstreamQuestion,
    oracle: {
      expected: "storage",
      useful: ["storage", "user-interface"],
      rationale:
        "Storage owns persistence; the UI answer is also useful because a visible control is explicitly required.",
    },
  },
  {
    id: "score-no-code",
    kind: "score",
    state:
      "Explain why the server returned a timeout to the caller. Do not change code or configuration.",
    question: changeCountQuestion,
    oracle: {
      expected: "0",
      useful: ["0"],
      rationale:
        "The request asks for an explanation and explicitly excludes implementation changes.",
    },
  },
  {
    id: "score-one-document-area",
    kind: "score",
    state: "Change one sentence in the user guide to clarify how to retry a request.",
    question: changeCountQuestion,
    oracle: {
      expected: "1",
      useful: ["1"],
      rationale: "Only one documentation area is named.",
    },
  },
  {
    id: "score-storage-and-ui",
    kind: "score",
    state:
      "Add a database setting for notification interval and expose it with an editable Settings control.",
    question: changeCountQuestion,
    oracle: {
      expected: "2",
      useful: ["2", "3"],
      rationale:
        "Storage and Settings UI are two required areas; a broader multi-area estimate remains useful for planning.",
    },
  },
  {
    id: "score-three-areas",
    kind: "score",
    state:
      "Add a server route, a Settings control for selecting its provider, and user documentation for the new option.",
    question: changeCountQuestion,
    oracle: {
      expected: "3",
      useful: ["2", "3"],
      rationale:
        "Server behavior, UI, and documentation are three distinct areas; identifying a multi-area change is still useful.",
    },
  },
]

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

export const SYSTEM_ONE_CORPUS_ID = "public-synthetic-system-one"
export const SYSTEM_ONE_CORPUS_REVISION = 1
export const SYSTEM_ONE_CORPUS: readonly SystemOneStudyCase[] = deepFreeze(mutableCorpus)
export const SYSTEM_ONE_CORPUS_SHA256 = createHash("sha256")
  .update(JSON.stringify(SYSTEM_ONE_CORPUS))
  .digest("hex")

export function questionForStudyCase(testCase: SystemOneStudyCase) {
  return { answer: testCase.question }
}

function validateStudyCase(testCase: SystemOneStudyCase) {
  const expectedType = { binary: "noul", choice: "choice", score: "score" }[
    testCase.kind
  ] as SystemOneQuestion["type"]
  if (testCase.question.type !== expectedType)
    throw new Error(`Study case ${testCase.id} type does not match its typed question`)
  if (
    !testCase.id ||
    !testCase.state.trim() ||
    !testCase.oracle.rationale.trim() ||
    !testCase.oracle.useful.includes(testCase.oracle.expected)
  )
    throw new Error(`Study case ${testCase.id || "<unnamed>"} has an incomplete oracle`)
}

export function assertFrozenStudyCorpus(corpus: readonly SystemOneStudyCase[] = SYSTEM_ONE_CORPUS) {
  const ids = new Set<string>()
  for (const testCase of corpus) {
    validateStudyCase(testCase)
    if (ids.has(testCase.id)) throw new Error(`Duplicate study case ${testCase.id}`)
    ids.add(testCase.id)
  }
}
