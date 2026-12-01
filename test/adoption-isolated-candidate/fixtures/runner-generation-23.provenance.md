# Pre-LZ342 runner generation 23

`runner-generation-23.sqlite.gz` contains a synthetic, populated LAZERS-owned
database created by the required startup installer at Git commit
`1d65b7d5d9908691457345db8f8cc36809404ede`. Its runner generation is 23 and
`runner_adoptions` has neither `candidate_index` nor `candidate_workspace`.
It is not a published release fixture.

From the current checkout, with the baseline commit checked out cleanly and its
locked dependencies installed:

```sh
bun run test/adoption-isolated-candidate/fixtures/build-runner-generation-23.fixture.ts <baseline-checkout>
```

The builder checks the baseline revision and imports its `prepareDatabase`,
`RunnerStore`, adoption fingerprint function, and review staging API. It seeds a
synthetic failed attempt, then records an active adoption, a completed task check
and a staged review with the old stores. It compresses the database after
closing it. The builder does not modify the baseline checkout, fabricate an
older schema from current code, or read any live database.
