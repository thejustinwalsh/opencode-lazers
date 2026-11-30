/** Another process claiming due Automata: `bun claim-process.fixture.ts <database> <project> <now>`. */
import { TaskRepository } from "../storage.ts"
import { AutomataStore } from "./store.ts"

const [path, project, now] = process.argv.slice(2) as [string, string, string]
const repository = new TaskRepository(path, project)
const store = new AutomataStore(repository)
// Every process starts at the same moment, so they compete for the claim.
while (Date.now() < Number(process.env.START_AT)) await Bun.sleep(1)
const claimed = await repository.retryBusy(() => store.claimDue(Number(now)))
repository.close()
console.log(JSON.stringify(claimed.map((run) => run.id)))
