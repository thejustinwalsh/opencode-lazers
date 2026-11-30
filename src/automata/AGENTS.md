# Automata

A due occurrence is one run; a run is one native session. Design: `design/automata.md`.

## Ownership

| Work                                                                                      | Owner                        |
| ----------------------------------------------------------------------------------------- | ---------------------------- |
| The run's session, its native subagents and jobs                                          | Automata (`host.ts`)         |
| Task workers, planning reviewers, integration Auditors, continuations, Architect renewals | their table (`ownership.ts`) |
| A person's message, or an outcome LAZERS delivers, after Stop                             | not the run's                |

Native `parentID` is not ownership. Anything `delegatedSessions` names, and everything below it, is
never observed, awaited, stopped or moved by a run. A new LAZERS table that creates sessions joins it.

## Lifecycle

- States live in `src/runner/lifecycle-machines.ts`; every move goes through `AutomataStore.move`.
- Delegated work ends when OpenCode delivers its result, not when its process exits. Read the job
  ledger before the active and inbox facts; a held notice is a result still to be taken, so wake the session.
- Create and prompt with ids stored at claim. OpenCode answers a repeated id with what it has.
- A cut-off turn keeps its execution claim and restart resumes it. `interrupt` does not release the
  claim of an idle session. Repeating a taken prompt id does, without a model call; `session.move`
  does too, but takes the session's children with it.
- Stop stores `stopping` first and becomes `cancelled` only when the host reports no own work and no claim.
- Panels in a run's folder route by session metadata; `callers.ts` admits from stored links only.

## Files

| File           | Holds                                       |
| -------------- | ------------------------------------------- |
| `engine.ts`    | launch, `decideRun`, `halt`, cleanup        |
| `host.ts`      | what OpenCode says; native calls            |
| `ownership.ts` | sessions other authorities own              |
| `store.ts`     | claims, transitions, links, artifact pieces |
| `core.ts`      | events, wake and admission for a project    |
| `location.ts`  | run folders and path containment            |

Artifact runs decide without asking and log it (`agent.md`); Architect runs keep the Architect's guidance.
