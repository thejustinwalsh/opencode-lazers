# Genuine v0.2.1 upgrade fixture

`legacy-v0.2.1.sqlite` is a deterministic synthetic database built from the
published tag's source, not from current installers with rewound markers.

- Source: `git archive v0.2.1`, commit
  `74ccd4a6c51904119c02c430fa1615eb11e84746`.
- Builder: `build-v0.2.1-fixture.ts` requires the extracted 0.2.1 source tree,
  checks `package.json`, and calls that version's `prepareDatabase()`,
  `TaskRepository.insert()`, `RunnerStore.submit()`, `ProgressRecorder.report()`,
  and `AuditHistory` installer.
- Command:
  `bun run test/upgrade/fixtures/build-v0.2.1-fixture.ts <v0.2.1-source-root>`
- Synthetic records include one running task, queued plan promoted to an active
  attempt, model route and project setting, a progress fact, and one stored audit
  report/finding. IDs, timestamps, and source data are fixed by the builder. No
  private or live database content is included.
- The seed has `user_version=10`; the release installer creates 142 tables and
  the genuine audit installer adds four. `code_review_comparisons`,
  `code_review_files`, and `code_review_symbol_indexes` are absent. Current
  pre-release Review tables are covered separately by
  `pre-release-review.test.ts`.

That separate test creates current Review records through today's registered
stores before startup: a pinned comparison/file/blob, symbol facts, an anchored
discussion and comments, an integration record, audit content, settings, and a
model mapping. It then verifies those contents through the current registered
read APIs after pre-core preparation. It is deliberately not presented as
historical release provenance.
