import { expect, test } from "bun:test"
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { automataFixture } from "./automata.fixture.ts"

test("materialization preserves exact revisions and edited copies, never sources", async () => {
  const f = automataFixture()
  try {
    const id = await f.create()
    const claim = f.store.claimManual({ id, requestID: crypto.randomUUID(), now: f.clock.now })
    if (!("run" in claim)) throw new Error("busy")
    const run = claim.run
    const source = join(f.root, "source")
    const binary = Uint8Array.from([0, 255, 1, 42])
    await writeFile(source, binary)
    const first = await f.store.saveArtifact({
      run,
      sessionID: run.session_id,
      name: "../hostile\\file.bin",
      mediaType: "application/octet-stream",
      content: { path: source },
      sourcePath: source,
      expectedRevision: 0,
      now: f.clock.now,
    })
    if ("conflict" in first) throw new Error("conflict")
    await f.store.saveArtifact({
      run,
      sessionID: run.session_id,
      name: "../hostile\\file.bin",
      mediaType: "application/octet-stream",
      content: Uint8Array.of(9),
      expectedRevision: 1,
      now: f.clock.now,
    })
    await writeFile(source, "changed source")
    const open = async (revision: number) => {
      const result = await f.operations.materialize({ artifactID: first.id, revision })
      if (!result.ok) throw new Error(result.message)
      return result.path
    }
    const one = await open(1)
    expect(dirname(one)).toBe(join(dirname(f.path), "artifact-files"))
    expect(await readFile(one)).toEqual(Buffer.from(binary))
    expect(await readFile(source, "utf8")).toBe("changed source")
    await rm(source)
    expect(await open(1)).toBe(one)
    await writeFile(one, "edited")
    const another = await open(1)
    expect(another).not.toBe(one)
    expect(await readFile(one, "utf8")).toBe("edited")
    expect(await readFile(another)).toEqual(Buffer.from(binary))
    expect(await readFile(await open(2))).toEqual(Buffer.from([9]))
    await rm(another)
    const outside = join(f.root, "outside-file")
    await writeFile(outside, "do not touch")
    await symlink(outside, another)
    const safe = await open(1)
    expect(safe).not.toBe(another)
    expect(await readFile(outside, "utf8")).toBe("do not touch")
    expect((await f.operations.materialize({ artifactID: first.id, revision: 3 })).ok).toBe(false)
    expect(
      (await f.operations.materialize({ artifactID: crypto.randomUUID(), revision: 1 })).ok,
    ).toBe(false)
    f.repository.atomic((db) =>
      db
        .query("UPDATE automata_artifacts SET project_directory=? WHERE id=?")
        .run("/foreign", first.id),
    )
    expect((await f.operations.materialize({ artifactID: first.id, revision: 1 })).ok).toBe(false)
  } finally {
    f.close()
  }
})

test("a symlinked artifact storage directory is rejected", async () => {
  const f = automataFixture()
  try {
    const id = await f.create()
    const claim = f.store.claimManual({ id, requestID: crypto.randomUUID(), now: f.clock.now })
    if (!("run" in claim)) throw new Error("busy")
    const saved = await f.store.saveArtifact({
      run: claim.run,
      sessionID: claim.run.session_id,
      name: "test",
      mediaType: "text/plain",
      content: new TextEncoder().encode("test"),
      expectedRevision: 0,
      now: f.clock.now,
    })
    if ("conflict" in saved) throw new Error("conflict")
    const outside = join(f.root, "outside")
    await mkdir(outside)
    await symlink(outside, join(dirname(f.path), "artifact-files"))
    expect((await f.operations.materialize({ artifactID: saved.id, revision: 1 })).ok).toBe(false)
    expect(await Array.fromAsync(new Bun.Glob("*").scan(outside))).toEqual([])
  } finally {
    f.close()
  }
})
