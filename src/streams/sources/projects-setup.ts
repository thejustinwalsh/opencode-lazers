import { defineSource } from "../source.ts"
import { PROJECTS_SOURCES, projectSetupColumns, type ProjectSetupFilter } from "./projects-ref.ts"

const SETUP = `(SELECT key,code,name,checkouts,setup_state AS state,setup_revision AS revision,
    setup_proof_date AS proofDate,
    json_object(
      'total',setup_proof_total,
      'proven',setup_proof_proven,
      'failed',setup_proof_failed,
      'notRun',setup_proof_not_run
    ) AS proofCounts
  FROM project_overview) AS project_setup`

/** A compact selected-project read; commands and proof output stay on the existing detail streams. */
defineSource({
  name: PROJECTS_SOURCES.setup,
  table: SETUP,
  tables: ["project_overview"],
  key: ["key"],
  orders: { key: [{ column: "key", direction: "asc" }] },
  filter: (input: ProjectSetupFilter) => ({
    where: "project_setup.key = ?",
    params: [input.key],
  }),
  columns: projectSetupColumns,
  count: { exact: "scan" },
})
