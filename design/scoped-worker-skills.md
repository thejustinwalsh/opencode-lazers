# Skill suggestions from the task’s edit scope

## Outcome

An Implementor receives installed skill IDs with short reasons in its native assignment. One task can use multiple platforms. The user can assign a vision model to a visual design task and still receive React Native guidance, or use the general Implementor for routine mobile work with the same skill. The existing model router selects the worker before skill selection starts.

## Flow

```mermaid
flowchart TD
  I[Gambit initialization or refresh] --> M[Save workspace-local import paths]
  A[Admit Implementor and bind session] --> C[Read installed skill metadata in its checkout]
  U[User starts setup or skill update] --> L[Architect reads installed catalog and repository layout]
  L --> R[Save project file and directory rules]
  C --> B{Reviewed map exists?}
  R --> B
  B -->|Yes| K[Match effective scope against installed mapped skills]
  K --> H
  B -->|No| S[Resolve effective edit and create scope]
  M --> E[Check live imports and nearest package manifest]
  S --> E
  E --> D{Clear installed skill?}
  D -->|Yes| P[Prepare optional guidance]
  D -->|Ambiguous candidates| J[One batched Jev decision]
  J --> P
  D -->|No evidence| H[Admit existing native prompt]
  P --> H
  H --> W[Worker can load suggested skills]
```

### Learning project assignments

The setup Architect reads every eligible installed skill’s ID, name and description in the canonical checkout. It inspects the repository and saves file and directory assignments with a short reason. The local project database keeps one revision per checkout. An empty reviewed map is valid. Concurrent refreshes must reconcile with the current revision. At dispatch the runtime consults the saved assignments and the worker checkout’s current catalog, omits protected paths and authored suggestions, and sends optional guidance with zero inference calls. Files added under a mapped directory inherit its assignments. A removed or disabled skill drops out at the next assignment.

A user can start a focused update with `/lz-update-skills`. On session entry an active project with a missing map or a map at least 30 days old receives a review reminder once per window. Starting the review requires the user to choose it. Schema generation 8 adds the checkout map table. Tasks and existing inventory remain usable on upgrade.

### Project inventory before the first skill review

Gambit initialization and refresh project observed product imports into a compact lookup keyed by checkout and package directory. The lookup stores up to one example path per recognized platform in each member. Refresh replaces changed examples and removes obsolete members in the inventory transaction. Dispatch reads the exact member’s hints, preferring the worker checkout and falling back to the canonical checkout. It reopens each hinted file in the worker’s checkout and rechecks package ownership. A renamed or removed example can yield less evidence until the next inventory refresh.

The first cut covers JavaScript and TypeScript. React Native and Expo indicate mobile. React DOM, Next and Remix React indicate web. Express, Fastify, Koa, Hono, Nest and the Node HTTP modules indicate backend work. A plain React import can serve either web or native. An extension or folder name alone cannot establish a platform.

### Fallback before the first skill review

The runtime lists skill metadata in the native location and resolves the task’s effective edit and create scope, including amendments. Exact paths require only local reads. Globs use the existing checkout file listing. Large globs are grouped by package root. Protected targets are excluded. Current file imports take precedence, and a new source file or directory can inherit its nearest manifest’s dependencies and freshly observed member imports. The same reads work in projects that have never initialized Gambits. Native read permission applies to source and manifest content.

The selector uses installed skill IDs, names and descriptions. It omits skills already suggested by the task and skills whose native metadata disables automatic invocation. It matches all scoped areas, so one task touching an API and a mobile app can receive both skills. Native OpenCode handles the worker’s eventual skill activation and permission checks.

| Observed evidence                                         | Dispatcher action                                                 |
| --------------------------------------------------------- | ----------------------------------------------------------------- |
| One platform and one general installed skill for it       | Attach the ID, scoped path and evidence. Use zero decision calls. |
| Shared React code or competing specialized skills         | Ask Jev one predicate per plausible skill in a single request.    |
| Missing evidence or no matching installed skill           | Continue with the authored task guidance.                         |
| Unavailable decision model, timeout, or malformed answers | Keep the mechanical suggestions and dispatch.                     |

Jev receives the objective, acceptance assertions, and a shortlist of descriptions and scoped platform evidence. Each predicate asks whether the requested behavior needs that skill’s expertise. Scores of 0.85 or higher qualify. It can select several skills or abstain. Automatic enrichment considers up to 40 paths or grouped areas and eight ambiguous candidates, with an eight-second cancellation budget for host reads and inference. Only the short suggestions enter the worker prompt.

### Binding, restart and upgrade

Skill selection runs while preparing the existing prompt effect, after native placement and scope preparation. Dispatch rechecks prompt admission, and suppresses a suggestion if the scope changed while preparing the turn. The journal owns native delivery. A restart after the prompt was recorded resumes the existing session. A warm continuation reuses the skill guidance already delivered for the same attempt and scope. A new session, custom compaction, or a scope change refreshes it. A reminder for an omitted completion skips skill selection. A crash before the journal claims the prompt can repeat advisory work. The existing prompt effect controls delivery in either case.

Gambits schema generation 7 adds the member lookup without rewriting inventories or tasks. Existing installations can immediately match scoped imports and manifests. Their next Gambit inventory refresh fills the optional examples. Worker identity, task phase, model selection and acceptance follow their existing runtime paths.

## Acceptance evidence

The mixed-workspace tests cover edit globs, new files, multiple platforms, protected paths, authored suggestions, changes to imports and manifests, stale inventory hints, and Jev failure. The native feature journey captures the actual Implementor input for an API edit and a new mobile file. The interrupted native worker scenario captures a shared-package recommendation and checks that the completion reminder after restart issues no second skill judgment.

[Behavior tests](../test/gambits/skill-handoff.test.ts) · [Native feature journey](../test/native-provider-loop/native-feature.scenario.ts) · [Native restart scenario](../test/native-provider-loop/native-omitted-completion.scenario.ts)
