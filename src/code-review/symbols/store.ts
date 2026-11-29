import type { Database } from "bun:sqlite"
import { schemaModules } from "../../database-schema.ts"
import type { TaskRepository } from "../../storage.ts"
import {
  CodeReviewSectionSchema,
  CodeReviewSourceIdentitySchema,
  CodeReviewSymbolSchema,
  type CodeReviewSection,
  type CodeReviewSourceIdentity,
  type CodeReviewSymbol,
} from "../contract.ts"
import type { InternalSymbolFact } from "./worker-protocol.ts"

type SymbolIndexState = "parsed" | "syntax-error" | "no-grammar"
type SectionState = "ready" | "fallback"

type SymbolIndexRow = {
  source_json: string
  producer_version: string
  state: SymbolIndexState
  symbol_count: number
}

type SectionIndexRow = {
  comparison_id: string
  source_id: string
  producer_version: string
  state: SectionState
  section_count: number
}

const MODULE = schemaModules["code-review-symbols"]
const MAX_SYMBOLS = 10_000
const MAX_SECTIONS = 20_000

export function installCodeReviewSymbolSchema(db: Database): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS code_review_symbol_indexes (
        project_directory TEXT NOT NULL,
        index_id TEXT NOT NULL,
        source_json TEXT NOT NULL,
        producer_version TEXT NOT NULL,
        state TEXT NOT NULL,
        symbol_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(project_directory,index_id)
      );
      CREATE TABLE IF NOT EXISTS code_review_symbol_facts (
        project_directory TEXT NOT NULL,
        index_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        symbol_id TEXT NOT NULL,
        parent_symbol_id TEXT,
        symbol_json TEXT NOT NULL,
        occurrence INTEGER NOT NULL,
        own_hash TEXT NOT NULL,
        shape_hash TEXT NOT NULL,
        signature_hash TEXT,
        own_text_hash TEXT NOT NULL,
        PRIMARY KEY(project_directory,index_id,ordinal),
        UNIQUE(project_directory,index_id,symbol_id),
        FOREIGN KEY(project_directory,index_id)
          REFERENCES code_review_symbol_indexes(project_directory,index_id)
          ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS code_review_symbol_page
        ON code_review_symbol_facts(project_directory,index_id,ordinal);
      CREATE TABLE IF NOT EXISTS code_review_section_indexes (
        project_directory TEXT NOT NULL,
        sections_id TEXT NOT NULL,
        comparison_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        producer_version TEXT NOT NULL,
        state TEXT NOT NULL,
        section_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(project_directory,sections_id)
      );
      CREATE TABLE IF NOT EXISTS code_review_section_facts (
        project_directory TEXT NOT NULL,
        sections_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        section_json TEXT NOT NULL,
        PRIMARY KEY(project_directory,sections_id,ordinal),
        FOREIGN KEY(project_directory,sections_id)
          REFERENCES code_review_section_indexes(project_directory,sections_id)
          ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS code_review_section_page
        ON code_review_section_facts(project_directory,sections_id,ordinal);
    `)
}

function sourceJSON(source: CodeReviewSourceIdentity): string {
  return JSON.stringify(CodeReviewSourceIdentitySchema.parse(source))
}

export class CodeReviewSymbolStore {
  constructor(readonly repository: TaskRepository) {
    repository.installSchema(
      "code-review-symbols",
      MODULE.generation,
      MODULE.tables,
      installCodeReviewSymbolSchema,
    )
  }

  indexMetadata(indexID: string): SymbolIndexRow | undefined {
    return this.repository.read(
      (db) =>
        db
          .query<SymbolIndexRow, [string, string]>(
            `SELECT source_json,producer_version,state,symbol_count
           FROM code_review_symbol_indexes WHERE project_directory=? AND index_id=?`,
          )
          .get(this.repository.projectDirectory, indexID) ?? undefined,
    )
  }

  indexFacts(indexID: string): InternalSymbolFact[] {
    return this.repository.read((db) => {
      const meta = db
        .query<{ symbol_count: number }, [string, string]>(
          `SELECT symbol_count FROM code_review_symbol_indexes
           WHERE project_directory=? AND index_id=?`,
        )
        .get(this.repository.projectDirectory, indexID)
      if (!meta) throw new Error("Stored symbol index is unavailable")
      if (meta.symbol_count > MAX_SYMBOLS) throw new Error("Stored symbol index exceeds capacity")
      const rows = db
        .query<
          {
            symbol_json: string
            occurrence: number
            own_hash: string
            shape_hash: string
            signature_hash: string | null
            own_text_hash: string
          },
          [string, string, number]
        >(
          `SELECT symbol_json,occurrence,own_hash,shape_hash,signature_hash,own_text_hash
           FROM code_review_symbol_facts
           WHERE project_directory=? AND index_id=?
           ORDER BY ordinal LIMIT ?`,
        )
        .all(this.repository.projectDirectory, indexID, MAX_SYMBOLS + 1)
      if (rows.length !== meta.symbol_count) throw new Error("Stored symbol index is incomplete")
      return rows.map((row) => ({
        symbol: CodeReviewSymbolSchema.parse(JSON.parse(row.symbol_json)),
        occurrence: row.occurrence,
        ownHash: row.own_hash,
        shapeHash: row.shape_hash,
        signatureHash: row.signature_hash,
        ownTextHash: row.own_text_hash,
      }))
    })
  }

  writeIndex(input: {
    indexID: string
    source: CodeReviewSourceIdentity
    producerVersion: string
    state: SymbolIndexState
    facts: readonly InternalSymbolFact[]
  }): void {
    if (input.facts.length > MAX_SYMBOLS) throw new Error("Symbol index exceeds capacity")
    const encoded = input.facts.map((fact) => JSON.stringify(fact.symbol))
    const encodedBytes = encoded.reduce((total, value) => total + Buffer.byteLength(value), 0)
    if (encodedBytes > 2_000_000) throw new Error("Symbol index exceeds storage capacity")
    this.repository.atomic((db) => {
      db.query(
        `INSERT OR IGNORE INTO code_review_symbol_indexes(
          project_directory,index_id,source_json,producer_version,state,symbol_count,created_at
        ) VALUES(?,?,?,?,?,?,?)`,
      ).run(
        this.repository.projectDirectory,
        input.indexID,
        sourceJSON(input.source),
        input.producerVersion,
        input.state,
        input.facts.length,
        Date.now(),
      )
      const saved = db
        .query<SymbolIndexRow, [string, string]>(
          `SELECT source_json,producer_version,state,symbol_count
           FROM code_review_symbol_indexes WHERE project_directory=? AND index_id=?`,
        )
        .get(this.repository.projectDirectory, input.indexID)
      if (
        !saved ||
        saved.source_json !== sourceJSON(input.source) ||
        saved.producer_version !== input.producerVersion ||
        saved.state !== input.state ||
        saved.symbol_count !== input.facts.length
      )
        throw new Error("Pinned symbol index identity conflicts with stored facts")

      const insert = db.query(
        `INSERT OR IGNORE INTO code_review_symbol_facts(
          project_directory,index_id,ordinal,symbol_id,parent_symbol_id,symbol_json,
          occurrence,own_hash,shape_hash,signature_hash,own_text_hash
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      input.facts.forEach((fact, ordinal) => {
        insert.run(
          this.repository.projectDirectory,
          input.indexID,
          ordinal,
          fact.symbol.id,
          fact.symbol.parent,
          encoded[ordinal]!,
          fact.occurrence,
          fact.ownHash,
          fact.shapeHash,
          fact.signatureHash,
          fact.ownTextHash,
        )
      })
    })
  }

  pageSymbols(indexID: string, offset: number, limit: number): CodeReviewSymbol[] {
    if (limit < 1 || limit > 100 || offset < 0 || !Number.isSafeInteger(offset))
      throw new RangeError("Invalid symbol page")
    return this.repository.read((db) => {
      const meta = db
        .query<{ symbol_count: number }, [string, string]>(
          `SELECT symbol_count FROM code_review_symbol_indexes
           WHERE project_directory=? AND index_id=?`,
        )
        .get(this.repository.projectDirectory, indexID)
      if (!meta) throw new Error("Stored symbol index is unavailable")
      const expected = Math.min(limit, Math.max(0, meta.symbol_count - offset))
      const rows = db
        .query<{ symbol_json: string }, [string, string, number, number]>(
          `SELECT symbol_json FROM code_review_symbol_facts
           WHERE project_directory=? AND index_id=? AND ordinal>=?
           ORDER BY ordinal LIMIT ?`,
        )
        .all(this.repository.projectDirectory, indexID, offset, limit)
      if (rows.length !== expected) throw new Error("Stored symbol index is incomplete")
      return rows.map((row) => CodeReviewSymbolSchema.parse(JSON.parse(row.symbol_json)))
    })
  }

  sectionIndex(sectionsID: string): SectionIndexRow | undefined {
    return this.repository.read(
      (db) =>
        db
          .query<SectionIndexRow, [string, string]>(
            `SELECT comparison_id,source_id,producer_version,state,section_count
           FROM code_review_section_indexes WHERE project_directory=? AND sections_id=?`,
          )
          .get(this.repository.projectDirectory, sectionsID) ?? undefined,
    )
  }

  writeSections(input: {
    sectionsID: string
    comparisonID: string
    sourceID: string
    producerVersion: string
    state: SectionState
    sections: readonly CodeReviewSection[]
  }): void {
    if (input.sections.length > MAX_SECTIONS) throw new Error("Section index exceeds capacity")
    const encoded = input.sections.map((section) =>
      JSON.stringify(CodeReviewSectionSchema.parse(section)),
    )
    const encodedBytes = encoded.reduce((total, value) => total + Buffer.byteLength(value), 0)
    if (encodedBytes > 2_000_000) throw new Error("Section index exceeds storage capacity")
    this.repository.atomic((db) => {
      db.query(
        `INSERT OR IGNORE INTO code_review_section_indexes(
          project_directory,sections_id,comparison_id,source_id,producer_version,state,
          section_count,created_at
        ) VALUES(?,?,?,?,?,?,?,?)`,
      ).run(
        this.repository.projectDirectory,
        input.sectionsID,
        input.comparisonID,
        input.sourceID,
        input.producerVersion,
        input.state,
        input.sections.length,
        Date.now(),
      )
      const saved = db
        .query<SectionIndexRow, [string, string]>(
          `SELECT comparison_id,source_id,producer_version,state,section_count
           FROM code_review_section_indexes WHERE project_directory=? AND sections_id=?`,
        )
        .get(this.repository.projectDirectory, input.sectionsID)
      if (
        !saved ||
        saved.comparison_id !== input.comparisonID ||
        saved.source_id !== input.sourceID ||
        saved.producer_version !== input.producerVersion ||
        saved.state !== input.state ||
        saved.section_count !== input.sections.length
      )
        throw new Error("Pinned section identity conflicts with stored facts")
      const insert = db.query(
        `INSERT OR IGNORE INTO code_review_section_facts(
          project_directory,sections_id,ordinal,section_json
        ) VALUES(?,?,?,?)`,
      )
      encoded.forEach((section, ordinal) =>
        insert.run(this.repository.projectDirectory, input.sectionsID, ordinal, section),
      )
    })
  }

  pageSections(sectionsID: string, offset: number, limit: number): CodeReviewSection[] {
    if (limit < 1 || limit > 100 || offset < 0 || !Number.isSafeInteger(offset))
      throw new RangeError("Invalid section page")
    return this.repository.read((db) => {
      const meta = db
        .query<{ section_count: number }, [string, string]>(
          `SELECT section_count FROM code_review_section_indexes
           WHERE project_directory=? AND sections_id=?`,
        )
        .get(this.repository.projectDirectory, sectionsID)
      if (!meta) throw new Error("Stored section index is unavailable")
      const expected = Math.min(limit, Math.max(0, meta.section_count - offset))
      const rows = db
        .query<{ section_json: string }, [string, string, number, number]>(
          `SELECT section_json FROM code_review_section_facts
           WHERE project_directory=? AND sections_id=? AND ordinal>=?
           ORDER BY ordinal LIMIT ?`,
        )
        .all(this.repository.projectDirectory, sectionsID, offset, limit)
      if (rows.length !== expected) throw new Error("Stored section index is incomplete")
      return rows.map((row) => CodeReviewSectionSchema.parse(JSON.parse(row.section_json)))
    })
  }
}
