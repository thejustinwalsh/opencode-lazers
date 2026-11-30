import { Buffer } from "node:buffer"
import type { Database } from "bun:sqlite"
import {
  InternalSymbolFactSchema,
  type InternalSymbolFact,
} from "../../code-review/symbols/worker-protocol.ts"
import { schemaModules } from "../../database-schema.ts"
import type { TaskRepository } from "../../storage.ts"

export type SearchParseState = "parsed" | "syntax-error" | "no-grammar"

export type SearchIndexMetadata = {
  content_hash: string
  producer_version: string
  state: SearchParseState
  symbol_count: number
  fact_bytes: number
}

const MODULE = schemaModules["context-source-search"]
const MAX_INDEXES = 10_000
const MAX_STORED_SYMBOLS = 500_000
const MAX_INDEX_BYTES = 2_000_000
const MAX_STORED_FACT_BYTES = 32 * 1024 * 1024
const MAX_PAGE = 100
type PruneRow = {
  fact_id: string
  symbol_count: number
  fact_bytes: number
  last_used_at: number
}
type IndexCursor = { lastUsedAt: number; factID: string }
type PruneTotals = { indexes: number; symbols: number; bytes: number }

function indexPage(db: Database, projectDirectory: string, cursor?: IndexCursor): PruneRow[] {
  if (cursor)
    return db
      .query<PruneRow, [string, number, number, string, number]>(
        `SELECT fact_id,symbol_count,fact_bytes,last_used_at
         FROM context_source_search_indexes
         WHERE project_directory=? AND
           (last_used_at < ? OR (last_used_at = ? AND fact_id < ?))
         ORDER BY last_used_at DESC,fact_id DESC LIMIT ?`,
      )
      .all(projectDirectory, cursor.lastUsedAt, cursor.lastUsedAt, cursor.factID, MAX_PAGE)
  return db
    .query<PruneRow, [string, number]>(
      `SELECT fact_id,symbol_count,fact_bytes,last_used_at
       FROM context_source_search_indexes
       WHERE project_directory=?
       ORDER BY last_used_at DESC,fact_id DESC LIMIT ?`,
    )
    .all(projectDirectory, MAX_PAGE)
}

function retainIndex(row: PruneRow, totals: PruneTotals): boolean {
  if (
    totals.indexes >= MAX_INDEXES ||
    totals.symbols + row.symbol_count > MAX_STORED_SYMBOLS ||
    totals.bytes + row.fact_bytes > MAX_STORED_FACT_BYTES
  )
    return false
  totals.indexes++
  totals.symbols += row.symbol_count
  totals.bytes += row.fact_bytes
  return true
}

function deleteIndex(db: Database, projectDirectory: string, factID: string): void {
  db.query(`DELETE FROM context_source_search_indexes WHERE project_directory=? AND fact_id=?`).run(
    projectDirectory,
    factID,
  )
}

function protectedTotals(
  db: Database,
  projectDirectory: string,
  protectedFactID: string,
): PruneTotals {
  const row = db
    .query<{ symbol_count: number; fact_bytes: number }, [string, string]>(
      `SELECT symbol_count,fact_bytes FROM context_source_search_indexes
       WHERE project_directory=? AND fact_id=?`,
    )
    .get(projectDirectory, protectedFactID)
  return {
    indexes: row ? 1 : 0,
    symbols: row?.symbol_count ?? 0,
    bytes: row?.fact_bytes ?? 0,
  }
}

function pruneIndexPage(
  db: Database,
  projectDirectory: string,
  protectedFactID: string,
  totals: PruneTotals,
  cursor?: IndexCursor,
): { cursor?: IndexCursor; hasMore: boolean } {
  const rows = indexPage(db, projectDirectory, cursor)
  for (const row of rows) {
    if (row.fact_id === protectedFactID || retainIndex(row, totals)) continue
    deleteIndex(db, projectDirectory, row.fact_id)
  }
  const last = rows.at(-1)
  return {
    ...(last ? { cursor: { lastUsedAt: last.last_used_at, factID: last.fact_id } } : {}),
    hasMore: rows.length === MAX_PAGE,
  }
}

function pruneIndexes(
  db: Database,
  projectDirectory: string,
  protectedFactID: string,
  totals: PruneTotals,
): void {
  let cursor: IndexCursor | undefined
  while (true) {
    const page = pruneIndexPage(db, projectDirectory, protectedFactID, totals, cursor)
    if (!page.hasMore || !page.cursor) return
    cursor = page.cursor
  }
}

export function installContextSourceSearchSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_source_search_indexes (
      project_directory TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      producer_version TEXT NOT NULL,
      state TEXT NOT NULL,
      symbol_count INTEGER NOT NULL,
      fact_bytes INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL,
      PRIMARY KEY(project_directory,fact_id)
    );
    CREATE TABLE IF NOT EXISTS context_source_search_facts (
      project_directory TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      symbol_id TEXT NOT NULL,
      fact_json TEXT NOT NULL,
      PRIMARY KEY(project_directory,fact_id,ordinal),
      UNIQUE(project_directory,fact_id,symbol_id),
      FOREIGN KEY(project_directory,fact_id)
        REFERENCES context_source_search_indexes(project_directory,fact_id)
        ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS context_source_search_fact_page
      ON context_source_search_facts(project_directory,fact_id,ordinal);
    CREATE INDEX IF NOT EXISTS context_source_search_lru
      ON context_source_search_indexes(project_directory,last_used_at);
  `)
}

export class ContextSourceSearchStore {
  constructor(readonly repository: TaskRepository) {
    repository.installSchema(
      "context-source-search",
      MODULE.generation,
      MODULE.tables,
      installContextSourceSearchSchema,
    )
  }

  index(factID: string): SearchIndexMetadata | undefined {
    return this.repository.read(
      (db) =>
        db
          .query<SearchIndexMetadata, [string, string]>(
            `SELECT content_hash,producer_version,state,symbol_count,fact_bytes
             FROM context_source_search_indexes WHERE project_directory=? AND fact_id=?`,
          )
          .get(this.repository.projectDirectory, factID) ?? undefined,
    )
  }

  writeIndex(input: {
    factID: string
    contentHash: string
    producerVersion: string
    state: SearchParseState
    facts: readonly InternalSymbolFact[]
  }): number {
    if (input.facts.length > 10_000) throw new Error("Source fact index exceeds capacity")
    const encoded = input.facts.map((fact) => JSON.stringify(fact))
    const factBytes = encoded.reduce((total, value) => total + Buffer.byteLength(value), 0)
    if (factBytes > MAX_INDEX_BYTES) throw new Error("Source fact index exceeds storage capacity")
    this.repository.atomic((db) => {
      db.query(
        `INSERT OR IGNORE INTO context_source_search_indexes(
          project_directory,fact_id,content_hash,producer_version,state,symbol_count,fact_bytes,
          last_used_at
        ) VALUES(?,?,?,?,?,?,?,?)`,
      ).run(
        this.repository.projectDirectory,
        input.factID,
        input.contentHash,
        input.producerVersion,
        input.state,
        input.facts.length,
        factBytes,
        Date.now(),
      )
      const saved = db
        .query<SearchIndexMetadata, [string, string]>(
          `SELECT content_hash,producer_version,state,symbol_count,fact_bytes
           FROM context_source_search_indexes WHERE project_directory=? AND fact_id=?`,
        )
        .get(this.repository.projectDirectory, input.factID)
      if (
        !saved ||
        saved.content_hash !== input.contentHash ||
        saved.producer_version !== input.producerVersion ||
        saved.state !== input.state ||
        saved.symbol_count !== input.facts.length ||
        saved.fact_bytes !== factBytes
      )
        throw new Error("Source fact identity conflicts with stored facts")

      const insert = db.query(
        `INSERT OR IGNORE INTO context_source_search_facts(
          project_directory,fact_id,ordinal,symbol_id,fact_json
        ) VALUES(?,?,?,?,?)`,
      )
      input.facts.forEach((fact, ordinal) => {
        insert.run(
          this.repository.projectDirectory,
          input.factID,
          ordinal,
          fact.symbol.id,
          encoded[ordinal]!,
        )
      })
      const stored = db
        .query<{ count: number }, [string, string]>(
          `SELECT count(*) AS count FROM context_source_search_facts
           WHERE project_directory=? AND fact_id=?`,
        )
        .get(this.repository.projectDirectory, input.factID)
      if (stored?.count !== input.facts.length)
        throw new Error("Stored source facts are incomplete")
      this.prune(db, input.factID)
    })
    return factBytes
  }

  pageFacts(factID: string, offset: number, limit = MAX_PAGE): InternalSymbolFact[] {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_PAGE
    )
      throw new RangeError("Invalid source fact page")
    return this.repository.read((db) => {
      const meta = db
        .query<{ symbol_count: number }, [string, string]>(
          `SELECT symbol_count FROM context_source_search_indexes
           WHERE project_directory=? AND fact_id=?`,
        )
        .get(this.repository.projectDirectory, factID)
      if (!meta) throw new Error("Source fact index was evicted")
      const expected = Math.min(limit, Math.max(0, meta.symbol_count - offset))
      const rows = db
        .query<{ fact_json: string }, [string, string, number, number]>(
          `SELECT fact_json FROM context_source_search_facts
           WHERE project_directory=? AND fact_id=? AND ordinal>=?
           ORDER BY ordinal LIMIT ?`,
        )
        .all(this.repository.projectDirectory, factID, offset, limit)
      if (rows.length !== expected) throw new Error("Stored source fact page is incomplete")
      return rows.map((row) => InternalSymbolFactSchema.parse(JSON.parse(row.fact_json)))
    })
  }

  fact(factID: string, symbolID: string): InternalSymbolFact | undefined {
    const row = this.repository.read((db) =>
      db
        .query<{ fact_json: string }, [string, string, string]>(
          `SELECT fact_json FROM context_source_search_facts
           WHERE project_directory=? AND fact_id=? AND symbol_id=?`,
        )
        .get(this.repository.projectDirectory, factID, symbolID),
    )
    return row ? InternalSymbolFactSchema.parse(JSON.parse(row.fact_json)) : undefined
  }

  touchMany(factIDs: Iterable<string>): void {
    const ids = [...new Set(factIDs)]
    if (ids.length === 0) return
    this.repository.atomic((db) => {
      const update = db.query(
        `UPDATE context_source_search_indexes SET last_used_at=?
         WHERE project_directory=? AND fact_id=?`,
      )
      const now = Date.now()
      for (const factID of ids) update.run(now, this.repository.projectDirectory, factID)
    })
  }

  private prune(db: Database, protectedFactID: string): void {
    const projectDirectory = this.repository.projectDirectory
    const totals = protectedTotals(db, projectDirectory, protectedFactID)
    pruneIndexes(db, projectDirectory, protectedFactID, totals)
  }
}
