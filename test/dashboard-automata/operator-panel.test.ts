import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Window } from "happy-dom"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { automataFixture, config } from "../../src/automata/automata.fixture.ts"
import { AutomataStore } from "../../src/automata/store.ts"
import { AutomataEngine } from "../../src/automata/engine.ts"
import { automataOperations } from "../../src/automata/operations.ts"
import { automataRoot } from "../../src/automata/location.ts"
import { registerAutomataRpc } from "../../src/automata/rpc.ts"
import { TaskRepository } from "../../src/storage.ts"
import { registerProject } from "../../src/project-key.ts"
import { acquireCore } from "../../src/core/registry.ts"
import { resolveOperatorScope } from "../../src/projects/operator-access.ts"
import type { OperatorTarget } from "../../src/projects/operator-contract.ts"
import { readerPool } from "../../src/streams/pool.ts"
import { createStreamsService } from "../../src/streams/rpc.ts"
import type { mountDashboardAutomata } from "../../src/fixtures/automata-panel-entry.tsx"

test("the real sessionless Automata surface routes writes and suspends without losing its draft", async () => {
  const dom = new Window({ url: "https://dashboard-automata.localhost" })
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const name of ["window", "document", "HTMLElement", "Node", "Element", "Event"]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, value: Reflect.get(dom, name) })
  }
  const outDir = fileURLToPath(
    new URL("../../node_modules/.cache/dashboard-automata-dom", import.meta.url),
  )
  const f = automataFixture()
  f.clock.now = Date.now()
  const beta = join(f.root, "beta")
  await mkdir(beta)
  const repository = new TaskRepository(f.path, beta)
  const stores = new Map([
    [f.project, f.store],
    [beta, new AutomataStore(repository)],
  ])
  const pools = readerPool(f.path, { workers: 1 })
  const betaEngine = new AutomataEngine({
    store: stores.get(beta)!,
    host: f.host,
    now: () => f.clock.now,
    projectDirectory: beta,
    root: automataRoot(f.path),
    title: (value) => value.name,
    task: () => undefined,
    onError: (error) => {
      throw error
    },
  })
  const handles = await Promise.all(
    [f.project, beta].map(async (directory) => {
      const { key } = await registerProject(directory === beta ? repository : f.repository, {
        directory,
        opencodeProjectID: directory,
      })
      return {
        directory,
        key,
        handle: acquireCore({
          key: `automata-test:${directory}`,
          projectDirectory: directory,
          databasePath: f.path,
          directory,
          ctx: {},
          create: () => ({ core: {}, dispose: () => {} }),
        }),
      }
    }),
  )
  let mounted: ReturnType<typeof mountDashboardAutomata> | undefined
  const reads: { source: string; target: { kind: string; key?: string; directory?: string } }[] = []
  const open = new Set<string>()
  const service = createStreamsService({
    pool: pools,
    changed: (stream, seq) => mounted?.streamChanged(stream, seq),
    context: {
      projectID: f.project,
      projectDirectory: f.project,
      projectIds: (id) => [id],
      assertRead: async () => {
        throw new Error("A Dashboard read used a native session")
      },
    },
    resolveOperatorScope: (target) => resolveOperatorScope(f.repository, target),
  })
  try {
    const perProject = new Map<
      string,
      Record<string, (input: never) => Effect.Effect<unknown, never>>
    >()
    const commands: { method: string; directory: string; input: Record<string, unknown> }[] = []
    for (const { directory } of handles) {
      const store = stores.get(directory)!
      await Effect.runPromise(
        Effect.scoped(
          registerAutomataRpc(
            {
              location: { directory },
              rpc: {
                register: (_contract: unknown, handlers: never) =>
                  Effect.sync(() => {
                    perProject.set(directory, handlers)
                  }),
              },
            } as never,
            automataOperations({
              store,
              engine: directory === beta ? betaEngine : f.engine,
              projectID: directory,
              databasePath: f.path,
              wake: () => {},
              now: () => f.clock.now,
            }),
            { id: directory, directory },
          ),
        ),
      )
    }
    const alphaID = await f.create({ name: "Alpha watch" })
    const betaID = crypto.randomUUID()
    stores.get(beta)!.save({
      id: betaID,
      expectedRevision: 0,
      config: config({ name: "Beta watch" }),
      now: f.clock.now,
      projectID: beta,
    })
    const invocation =
      (method: string) =>
      async (input: Record<string, unknown>, { location }: { location: { directory: string } }) => {
        commands.push({ method, directory: location.directory, input })
        return Effect.runPromise(perProject.get(location.directory)![method]!(input as never))
      }
    const betaTarget = { kind: "project" as const, key: handles[1]!.key, directory: beta }
    const sameStore = automataOperations({
      store: stores.get(beta)!,
      engine: betaEngine,
      projectID: beta,
      databasePath: f.path,
      wake: () => {},
    })
    expect(() => sameStore.authorizeOperator(betaTarget, join(beta, "sibling-worktree"))).toThrow(
      "not served by this location",
    )
    const wrongOwnerCommand = perProject.get(f.project)!.run!({
      operator: betaTarget,
      id: betaID,
      requestID: crypto.randomUUID(),
    } as never)
    await expect(Effect.runPromise(wrongOwnerCommand)).rejects.toThrow(
      "not served by this location",
    )
    await build({
      configFile: false,
      logLevel: "silent",
      plugins: [solid()],
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        lib: {
          entry: fileURLToPath(
            new URL("../../src/fixtures/automata-panel-entry.tsx", import.meta.url),
          ),
          formats: ["es"],
          fileName: "entry",
        },
        rolldownOptions: { output: { codeSplitting: false } },
      },
    })
    const fixture = (await import(pathToFileURL(`${outDir}/entry.js`).href)) as {
      mountDashboardAutomata: typeof mountDashboardAutomata
    }
    const root = dom.document.body as unknown as HTMLElement
    const scope = resolveOperatorScope(f.repository)
    let holdLookup = false
    let lookupSignal: AbortSignal | undefined
    mounted = fixture.mountDashboardAutomata(root, {
      scope,
      createDirectory: beta,
      rpc: {
        "lazers.streams": {
          ...service,
          operatorScope: (
            { target }: { target: OperatorTarget },
            options: { signal: AbortSignal },
          ) => {
            if (!holdLookup) return service.operatorScope(target)
            lookupSignal = options.signal
            return new Promise((_, reject) =>
              options.signal.addEventListener("abort", () => reject(options.signal.reason), {
                once: true,
              }),
            )
          },
          openOperator: async (
            request: Parameters<typeof service.openOperator>[0] & { target: OperatorTarget },
          ) => {
            reads.push({ source: request.source, target: request.target })
            open.add(request.stream)
            return service.openOperator(request, request.target)
          },
          close: (request: { stream: string }) => {
            open.delete(request.stream)
            return service.close(request)
          },
        },
        "lz.automata": Object.fromEntries(
          ["run", "save", "setState", "stop", "discardLocation", "materialize"].map((method) => [
            method,
            invocation(method),
          ]),
        ),
      } as never,
    })
    const find = (label: string) =>
      [...root.querySelectorAll("button")].find(
        (button) =>
          button.textContent?.trim() === label || button.getAttribute("aria-label") === label,
      )
    const until = async (predicate: () => unknown) => {
      const deadline = Date.now() + 6_000
      while (!predicate() && Date.now() < deadline) await Bun.sleep(15)
      expect(Boolean(predicate()), root.textContent ?? "").toBe(true)
    }
    const betaRow = () =>
      [...root.querySelectorAll<HTMLButtonElement>(".lz-automata-row")].find((row) =>
        row.textContent?.includes("Beta watch"),
      )
    await until(() => root.textContent?.includes("Alpha watch") && betaRow())
    betaRow()!.click()
    await until(() => find("Run now"))
    find("Run now")!.click()
    await until(
      () => stores.get(beta)!.runsBefore(betaID, Number.MAX_SAFE_INTEGER, 10).length === 1,
    )
    expect(f.runs(alphaID)).toHaveLength(0)
    expect(commands[0]).toMatchObject({
      method: "run",
      directory: beta,
      input: { operator: betaTarget, id: betaID },
    })
    expect(commands[0]?.input.sessionID).toBeUndefined()
    expect(reads).toContainEqual({ source: "automata.runs", target: betaTarget })

    const betaStore = stores.get(beta)!
    const run = betaStore.runsBefore(betaID, Number.MAX_SAFE_INTEGER, 1)[0]!
    const repeat = await Effect.runPromise(perProject.get(beta)!.run!(commands[0]!.input as never))
    expect(repeat).toMatchObject({ ok: true, runID: run.id })
    const save = await betaStore.saveArtifact({
      run,
      sessionID: run.session_id,
      name: "beta-report.txt",
      mediaType: "text/plain",
      content: new TextEncoder().encode("Beta only, revision one"),
      expectedRevision: 0,
      now: f.clock.now,
    })
    if ("conflict" in save) throw new Error("Unexpected artifact conflict")
    await betaStore.saveArtifact({
      run,
      sessionID: run.session_id,
      name: "beta-report.txt",
      mediaType: "text/plain",
      content: new TextEncoder().encode("Beta only, revision two"),
      expectedRevision: save.revision,
      now: f.clock.now + 1,
    })
    const artifact = () =>
      [...root.querySelectorAll<HTMLButtonElement>(".lazers-kit-row")].find((button) =>
        button.textContent?.includes("beta-report.txt"),
      )
    await until(artifact)
    artifact()!.click()
    await until(() => root.textContent?.includes("Beta only, revision two"))
    expect(reads).toContainEqual({ source: "automata.artifactContent", target: betaTarget })
    expect(find("Open in")).toBeUndefined()
    expect(find("Download")).toBeDefined()
    mounted.setScope({
      ...scope,
      coverage: {
        ...scope.coverage,
        projects: scope.coverage.projects.map((project) => ({
          ...project,
          name: `${project.name} (refreshed)`,
        })),
      },
    })
    expect(root.textContent).toContain("Beta only, revision two")
    mounted.setActive(false)
    await until(() => open.size === 0)
    mounted.setActive(true)
    await until(() => open.size > 0 && root.textContent?.includes("Beta only, revision two"))

    await betaEngine.tick()
    await until(() => find("Stop"))
    find("Stop")!.click()
    await until(() => betaStore.run(run.id)?.state === "cancelled")
    expect(commands.find((value) => value.method === "stop")).toMatchObject({
      directory: beta,
      input: { operator: betaTarget, runID: run.id },
    })
    const action = async (label: string) => {
      await until(() => find("Beta watch actions"))
      find("Beta watch actions")!.click()
      await until(() => find(label))
      find(label)!.click()
    }
    await action("Pause")
    await until(() => betaStore.get(betaID)?.state === "paused")
    await action("Resume")
    await until(() => betaStore.get(betaID)?.state === "active")
    await action("Archive")
    await until(() => !betaRow())
    find("Automata options")!.click()
    find("Show archived")!.click()
    await until(betaRow)
    betaRow()!.click()
    await action("Restore, paused")
    await until(() => betaStore.get(betaID)?.state === "paused")
    expect(commands.filter((value) => value.method === "setState")).toHaveLength(4)

    find("New Automata")!.click()
    const prompt = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt"]')!
    prompt.value = "Keep this unfinished draft"
    prompt.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event)
    mounted.setActive(false)
    await until(() => open.size === 0)
    mounted.setActive(true)
    await until(() => open.size > 0)
    expect(root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt"]')?.value).toBe(
      "Keep this unfinished draft",
    )
    expect(mounted.preferences().selectedID).toBe(betaID)
    const name = root.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    name.value = "An explicit Beta create"
    name.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event)
    const submit = () =>
      find("Create")!
        .closest("form")!
        .dispatchEvent(
          new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
        )
    holdLookup = true
    submit()
    await until(() => lookupSignal)
    mounted.setActive(false)
    await until(() => lookupSignal?.aborted)
    expect(commands.some((value) => value.method === "save")).toBe(false)
    holdLookup = false
    mounted.setActive(true)
    await until(() => open.size > 0 && !find("Create")?.disabled)
    submit()
    await until(() => commands.some((value) => value.method === "save"))
    expect(commands.find((value) => value.method === "save")).toMatchObject({
      directory: beta,
      input: { operator: betaTarget, expectedRevision: 0 },
    })
  } finally {
    mounted?.dispose()
    service.dispose()
    await Promise.all(handles.map(({ handle }) => handle.release()))
    pools.close()
    repository.close()
    f.close()
    await rm(outDir, { recursive: true, force: true })
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    dom.happyDOM.abort()
  }
})
