import { makeFixture as makeTrajectoryFixture } from "../../test/trajectory/fixture.ts"

export { firstAttemptID, secondAttemptID } from "../../test/trajectory/fixture.ts"

export function makeFixture(
  options?: Parameters<typeof makeTrajectoryFixture>[0],
): ReturnType<typeof makeTrajectoryFixture> {
  const fixture = makeTrajectoryFixture(options)
  fixture.store.atomic((db) =>
    db
      .query(
        `UPDATE runner_attempts
         SET policy=json_set(policy,'$.agent',COALESCE(json_extract(policy,'$.agent'),'lazers-implementor'))
         WHERE plan_id=?`,
      )
      .run(fixture.receipt.planID),
  )
  fixture.repository.close()
  return fixture
}
