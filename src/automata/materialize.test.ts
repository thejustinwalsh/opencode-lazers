import { expect, test } from "bun:test"
import { link, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { readdirSync, renameSync, symlinkSync, unlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { automataFixture } from "./automata.fixture.ts"

async function saveTestArtifact(
  f: ReturnType<typeof automataFixture>,
  content = new TextEncoder().encode("private bytes"),
) {
  const id = await f.create()
  const claim = f.store.claimManual({ id, requestID: crypto.randomUUID(), now: f.clock.now })
  if (!("run" in claim)) throw new Error("busy")
  const saved = await f.store.saveArtifact({
    run: claim.run,
    sessionID: claim.run.session_id,
    name: "test",
    mediaType: "application/octet-stream",
    content,
    expectedRevision: 0,
    now: f.clock.now,
  })
  if ("conflict" in saved) throw new Error("conflict")
  return saved
}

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
    const saved = await saveTestArtifact(f)
    const outside = join(f.root, "outside")
    await mkdir(outside)
    await symlink(outside, join(dirname(f.path), "artifact-files"))
    expect((await f.operations.materialize({ artifactID: saved.id, revision: 1 })).ok).toBe(false)
    expect(await Array.fromAsync(new Bun.Glob("*").scan(outside))).toEqual([])
  } finally {
    f.close()
  }
})

test("storage replaced while reading saved chunks cannot redirect a materialization", async () => {
  const f = automataFixture()
  try {
    const saved = await saveTestArtifact(f)
    const outside = join(f.root, "outside")
    await mkdir(outside)
    const directory = join(dirname(f.path), "artifact-files")
    const content = f.store.artifactContent.bind(f.store)
    let swapped = false
    f.store.artifactContent = function* (artifactID, revision) {
      yield* content(artifactID, revision)
      if (!swapped) {
        swapped = true
        renameSync(directory, `${directory}-kept`)
        symlinkSync(outside, directory)
      }
    }
    expect((await f.operations.materialize({ artifactID: saved.id, revision: 1 })).ok).toBe(false)
    expect(await Array.fromAsync(new Bun.Glob("*").scan(outside))).toEqual([])
  } finally {
    f.close()
  }
})

test("materialization streams multiple chunks and rejects hardlinked copies", async () => {
  const f = automataFixture()
  try {
    const bytes = Uint8Array.from({ length: 1024 * 1024 + 7 }, (_, index) => index % 256)
    const saved = await saveTestArtifact(f, bytes)
    expect([...f.store.artifactContent(saved.id, 1)].length).toBeGreaterThan(1)
    const first = await f.operations.materialize({ artifactID: saved.id, revision: 1 })
    if (!first.ok) throw new Error(first.message)
    expect(await readFile(first.path)).toEqual(Buffer.from(bytes))
    await link(first.path, join(f.root, "linked"))
    const next = await f.operations.materialize({ artifactID: saved.id, revision: 1 })
    if (!next.ok) throw new Error(next.message)
    expect(next.path).not.toBe(first.path)
    expect(await readFile(next.path)).toEqual(Buffer.from(bytes))
  } finally {
    f.close()
  }
})

test("replacement of storage during a write never returns an escaped launch path", async () => {
  const f = automataFixture()
  try {
    const saved = await saveTestArtifact(f)
    const outside = join(f.root, "outside")
    await mkdir(outside)
    const directory = join(dirname(f.path), "artifact-files")
    const content = f.store.artifactContent.bind(f.store)
    let reads = 0
    f.store.artifactContent = function* (artifactID, revision) {
      yield* content(artifactID, revision)
      if (++reads === 2) {
        renameSync(directory, `${directory}-kept`)
        symlinkSync(outside, directory)
      }
    }
    expect((await f.operations.materialize({ artifactID: saved.id, revision: 1 })).ok).toBe(false)
    expect(await Array.fromAsync(new Bun.Glob("*").scan(outside))).toEqual([])
  } finally {
    f.close()
  }
})

test("replacement of a newly written leaf cannot redirect the returned launch path", async () => {
  const f = automataFixture()
  try {
    const saved = await saveTestArtifact(f)
    const outside = join(f.root, "outside-file")
    await writeFile(outside, "do not touch")
    const directory = join(dirname(f.path), "artifact-files")
    const content = f.store.artifactContent.bind(f.store)
    let reads = 0
    let replaced: string | undefined
    f.store.artifactContent = function* (artifactID, revision) {
      yield* content(artifactID, revision)
      if (++reads === 2) {
        replaced = join(directory, readdirSync(directory)[0]!)
        unlinkSync(replaced)
        symlinkSync(outside, replaced)
      }
    }
    const result = await f.operations.materialize({ artifactID: saved.id, revision: 1 })
    if (!result.ok) throw new Error(result.message)
    expect(result.path).not.toBe(replaced)
    expect(await readFile(result.path, "utf8")).toBe("private bytes")
    expect(await readFile(outside, "utf8")).toBe("do not touch")
  } finally {
    f.close()
  }
})

test("failed chunk writes close the file and leave partial copies untouched on retry", async () => {
  const f = automataFixture()
  try {
    const saved = await saveTestArtifact(f)
    const content = f.store.artifactContent.bind(f.store)
    let reads = 0
    f.store.artifactContent = function* (artifactID, revision) {
      if (++reads !== 2) return yield* content(artifactID, revision)
      yield new TextEncoder().encode("partial")
      throw new Error("chunk read failed")
    }
    expect(await f.operations.materialize({ artifactID: saved.id, revision: 1 })).toMatchObject({
      ok: false,
      message: "chunk read failed",
    })
    f.store.artifactContent = content
    const directory = join(dirname(f.path), "artifact-files")
    const partial = join(directory, readdirSync(directory)[0]!)
    const before = await readFile(partial)
    const retry = await f.operations.materialize({ artifactID: saved.id, revision: 1 })
    if (!retry.ok) throw new Error(retry.message)
    expect(retry.path).not.toBe(partial)
    expect(await readFile(retry.path, "utf8")).toBe("private bytes")
    expect(await readFile(partial)).toEqual(before)
    await rm(partial)
  } finally {
    f.close()
  }
})
