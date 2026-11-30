---
name: dogfood
description: Exercise LAZERS through the regular OpenCode Desktop when the user explicitly requests dogfooding. Does not apply to product agents or ordinary repair requests.
---

# Dogfood

Apply this workflow to the testing session only when the user explicitly asks to
dogfood. Product agents follow their own packaged instructions.

Read README.md and inspect current runtime state. Present the
user's feature request through OpenCode Desktop, answer Architect's native
questions, and observe trajectories and delivered behavior. Use Architect to
specify and execute the work; runtime owns dispatch and task state.

Let Architect make repair, advice, reassessment, integration and takeover
decisions. Evaluate whether those decisions produced progress. Do not supply
unsolicited steering or substitute manual implementation for the workflow under
test. Architect asks the human when a material decision requires guidance.

A direct user instruction to fix or intervene authorizes that development work;
coordinate active writers, implement, verify and commit the correction, and check
its native behavior. Record the intervention and its cause separately from
autonomous recovery. Resume dogfooding when requested.

Report delivered changes, observed outcomes, remaining failures and manual
assistance. Message delivery, queued work and passing tests alone do not establish
that the product workflow completed.
