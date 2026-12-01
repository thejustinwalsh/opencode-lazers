# Isolated-candidate adoption slice

This slice ports the reviewed adoption increment from `7e9b2e387274efe189dd58edc17f9bc7fe6aeac5`, its final registered-checkout behavior from `8575f6ad193c3bbf2a90d9bdf9c8ae1fa0527032` and `2d13a2978720db10f74b4726de9acfe72696e22d`, and generation-24 migration from `f03e848bd699d9866ab3c2cc2a515f4c6e2406c2`. The original upgrade regression and populated generation-23 fixture remain under `test/adoption-isolated-candidate/`; only fixture-relative paths are adjusted. The migration test exercises this checkout's source, including transactional install, repeat startup, rollback/retry, and preservation of seeded adoption and review state.

The fixture was generated against `1d65b7d5d9908691457345db8f8cc36809404ede` using its retained builder. From the repository root, regenerate only with an exact clean checkout of that baseline and locked dependencies:

```sh
bun run test/adoption-isolated-candidate/fixtures/build-runner-generation-23.fixture.ts <baseline-checkout>
```

The builder imports the baseline's real startup installer, runner store, adoption fingerprint, and review staging APIs. It writes only the requested fixture; it does not access live databases or synthesize the old schema from current code.
