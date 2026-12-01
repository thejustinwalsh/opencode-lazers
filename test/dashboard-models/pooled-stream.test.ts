import { expect, test } from "bun:test"
import { join } from "node:path"
import { mkdirSync } from "node:fs"
import { registerProject } from "../../src/project-key.ts"
import { resolveOperatorScope } from "../../src/projects/operator-access.ts"
import { TaskRepository } from "../../src/storage.ts"
import { ensureModelCandidatesSchema } from "../../src/models/candidate-store.ts"
import { StoredDecisionViewRequestSchema } from "../../src/models/decision-view-build.ts"
import { DecisionViews } from "../../src/models/decision-views.ts"
import { createThreadedDecisionWorker } from "../../src/models/decision-worker-client.ts"
import { defaultModelPriceSourcePolicy } from "../../src/models/price-source-settings.ts"
import { ModelEvidenceStore } from "../../src/models/source-store.ts"
import { registerDecisionViewOpener } from "../../src/models/decision-view-registry.ts"
import { modelPricePolicySource, modelViewSource } from "../../src/streams/sources/models.ts"
import type { StreamContext } from "../../src/streams/source.ts"
import { makeLedgerFixture } from "../models-observation-ledger/fixtures/ledger.ts"
import { rewriteAttemptFacts } from "../models-observation-ledger/fixtures/attempt-facts.ts"
import { seedEvidenceCorpus } from "../../src/models/candidate.fixture.ts"

test("pooled Models streams open a single lease using only admitted checkout membership", async () => {
  const directory = "/dashboard-models-test"
  const requests: unknown[] = []
  const released: number[] = []
  const policyReads: string[] = []
  const unregister = registerDecisionViewOpener(directory, {
    datastoreID: "dashboard-fixture",
    open(request) {
      requests.push(request)
      return 31
    },
    release: (id) => released.push(id),
  })
  const unregisterForeign = registerDecisionViewOpener(directory, {
    datastoreID: "foreign",
    open: () => {
      throw new Error("Opened a foreign registry")
    },
    release: () => {
      throw new Error("Released a foreign lease")
    },
    refreshPricePolicy: async () => {
      throw new Error("Refreshed a foreign policy")
    },
  })
  const unregisterPolicy = registerDecisionViewOpener("/registered/a", {
    datastoreID: "dashboard-fixture",
    open: () => {
      throw new Error("A policy read opened a view")
    },
    release: () => {},
    refreshPricePolicy: async () => {
      policyReads.push("/registered/a")
    },
  })
  const unregisterForeignPolicy = registerDecisionViewOpener("/registered/a", {
    datastoreID: "foreign",
    open: () => {
      throw new Error("A policy read opened a foreign view")
    },
    release: () => {},
    refreshPricePolicy: async () => {
      throw new Error("Refreshed a foreign checkout policy")
    },
  })
  try {
    const context = {
      projectDirectory: directory,
      operatorScope: {
        target: { kind: "all" },
        directories: ["/registered/z", "/registered/a", "/registered/z"],
        coverage: { datastore: { id: "dashboard-fixture" } },
      },
      assertAction: () => {
        throw new Error("No session authorization for operator scope")
      },
    } as unknown as StreamContext
    const filter = await modelViewSource.authorize!(
      {
        projectDirectory: "/forged",
        projectDirectories: ["/forged"],
        viewID: 999,
        operatorViewKey: "forged",
        operatorDatastoreID: "foreign",
        pooled: true,
        view: { filters: { persona: null, taskKind: null, period: { from: null, to: null } } },
      },
      context,
    )
    expect(requests).toEqual([
      {
        projects: ["/registered/a", "/registered/z"],
        filters: { persona: null, taskKind: null, period: { from: null, to: null } },
        taskID: null,
        basis: null,
      },
    ])
    expect(modelViewSource.filter(filter)).toEqual({
      where: "model_decision_views.id = ?",
      params: [31],
    })
    modelViewSource.release?.(filter)
    expect(released).toEqual([31])
    await modelPricePolicySource.authorize!(
      { projectDirectory: "/forged" },
      { ...context, operatorScope: { ...context.operatorScope!, directories: ["/registered/a"] } },
    )
    expect(policyReads).toEqual(["/registered/a"])
  } finally {
    unregisterForeignPolicy()
    unregisterPolicy()
    unregisterForeign()
    unregister()
  }
})

test("an operator lease runs the threaded pooled producer and stores the priced retry cohort", async () => {
  const fixture = makeLedgerFixture()
  const { path, projectDirectory } = fixture
  const repository = new TaskRepository(path, projectDirectory)
  const unloadedDirectory = join(projectDirectory, "unloaded-checkout")
  mkdirSync(unloadedDirectory)
  const unloaded = new TaskRepository(path, unloadedDirectory)
  const sources = new ModelEvidenceStore(path, projectDirectory)
  const priceRequests: string[] = []
  const worker = createThreadedDecisionWorker({
    path,
    async readPriceInputs(_signal, project) {
      priceRequests.push(project!)
      if (project !== projectDirectory) throw new Error("No live checkout provider")
      return { policy: defaultModelPriceSourcePolicy(), openrouter: "configured" }
    },
  })
  const views = new DecisionViews(path, worker, async () => [])
  let unregister = () => {}
  try {
    await registerProject(repository, {
      directory: projectDirectory,
      opencodeProjectID: fixture.projectID,
    })
    await registerProject(unloaded, { directory: unloadedDirectory, opencodeProjectID: "unloaded" })
    const operatorScope = resolveOperatorScope(repository, { kind: "all" }, () => [
      projectDirectory,
    ])
    ensureModelCandidatesSchema(repository)
    seedEvidenceCorpus(sources, projectDirectory, new Date().toISOString())
    const route = { providerID: "openrouter", modelID: "vendor/model", variant: "high" }
    rewriteAttemptFacts(path, fixture.projectID, fixture.attempts.failed.id, route, [150])
    rewriteAttemptFacts(path, fixture.projectID, fixture.attempts.accepted.id, route, [350, 100])
    unregister = registerDecisionViewOpener(projectDirectory, {
      datastoreID: operatorScope.coverage.datastore.id,
      open: (request) =>
        views.open(projectDirectory, StoredDecisionViewRequestSchema.parse(request)),
      release: (id) => views.release(id),
    })
    const lease = await modelViewSource.authorize!(
      {
        projectDirectory,
        pooled: true,
        view: {
          filters: {
            persona: null,
            taskKind: "feature-implementation",
            period: { from: null, to: null },
          },
        },
      },
      { projectDirectory, operatorScope } as StreamContext,
    )
    await views.settle()
    expect(views.lastError).toBeUndefined()
    const row = repository.read((db) =>
      db
        .query<{ inspection: string; chart: string }, [number]>(
          "SELECT inspection,chart FROM model_decision_points WHERE view_id=? AND y IS NOT NULL",
        )
        .get(lease.viewID!),
    )
    expect(JSON.parse(row!.inspection)).toMatchObject({
      configuration: { route },
      cohort: {
        acceptedTaskCount: 1,
        attemptCount: 2,
        failedAttemptCount: 1,
        retryAttemptCount: 1,
      },
      efficiency: {
        tokensPerAcceptedTask: 600,
        currentMarketUSDPerAcceptedTask: expect.any(Number),
      },
    })
    expect(JSON.parse(row!.chart)).toMatchObject({ marketSource: "openrouter" })
    expect(priceRequests.filter((project) => project === projectDirectory)).toHaveLength(1)
    expect(priceRequests).toContain(unloadedDirectory)
    modelViewSource.release?.(lease)
    expect(views.holders(lease.viewID!)).toBe(0)
  } finally {
    unregister()
    views.close()
    worker.close()
    sources.close()
    unloaded.close()
    repository.close()
    fixture.close()
  }
})
