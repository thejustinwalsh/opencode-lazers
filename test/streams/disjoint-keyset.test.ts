import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { defineSource, slideQuery, windowQuery } from "../../src/streams/source.ts"

test("disjoint indexed keysets preserve ties, both directions, inclusive anchors and existence", () => {
  const db = new Database(":memory:")
  try {
    db.exec("CREATE TABLE items(scope TEXT NOT NULL,at INTEGER NOT NULL,id INTEGER NOT NULL)")
    db.exec("CREATE INDEX item_page ON items(scope,at,id)")
    const insert = db.query("INSERT INTO items VALUES('a',?,?)")
    for (let id = 1; id <= 30; id++) insert.run(Math.floor(id / 10), id)
    const source = defineSource({
      name: "unit.disjoint-keyset",
      table: "items",
      key: ["at", "id"],
      orders: {
        forward: [
          { column: "at", direction: "asc" },
          { column: "id", direction: "asc" },
        ],
        reverse: [
          { column: "at", direction: "desc" },
          { column: "id", direction: "desc" },
        ],
      },
      keyset: "disjoint-non-null",
      columns: { at: "int", id: "int" },
      filter: () => ({ where: "scope=?", params: ["a"] }),
    } as const)
    for (const order of ["forward", "reverse"]) {
      const sign = order === "forward" ? 1 : -1
      const reference = db
        .query<{ at: number; id: number }, []>("SELECT at,id FROM items WHERE scope='a'")
        .all()
        .sort((a, b) => sign * (a.at - b.at || a.id - b.id))
      const edge = reference[14]!
      const values = [edge.at, edge.id]
      const query = windowQuery(source as never, {
        filter: {},
        order,
        anchor: { values, place: "start" },
        window: 5,
      })
      expect(db.query(query.rows.sql).all(...query.rows.params)).toEqual(reference.slice(14, 19))
      for (const side of ["before", "after"] as const) {
        const slide = slideQuery(source as never, {
          filter: {},
          order,
          side,
          edge: values,
          limit: 5,
          offset: 0,
          window: 5,
        })
        const actual = db.query(slide.query.sql).all(...slide.query.params)
        if (slide.reversed) actual.reverse()
        expect(actual).toEqual(side === "before" ? reference.slice(9, 14) : reference.slice(15, 20))
        const probe = query[side](values)
        expect(Object.values(db.query(probe.sql).get(...probe.params)!)[0]).toBe(1)
        expect(probe.sql).toContain("UNION ALL")
      }
      const first = reference[0]!
      const last = reference.at(-1)!
      for (const [side, row] of [
        ["before", first],
        ["after", last],
      ] as const) {
        const probe = query[side]([row.at, row.id])
        expect(Object.values(db.query(probe.sql).get(...probe.params)!)[0]).toBe(0)
      }
    }
  } finally {
    db.close()
  }
})
