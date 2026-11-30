# Integration review

- `store.ts: forSession` binds the Auditor session to its review. Native parentage does not transfer control to another subsystem.
- Review the staged candidate and selected target through existing review operations. Target selection alone is not Auditor completion.
- Failures return actionable continuation to Architect; preserve candidate commits and review history. Cleanup is a separate obligation, not a reason to discard accepted work.
