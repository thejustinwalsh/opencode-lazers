# Installation

- `installation/contract.ts: installExtensions` commits required schema/data changes atomically; runtime activation runs after commit.
- Register generations and tables in `../database-schema.ts`; upgrade existing data, not only fresh fixtures.
- A schema installer must not start workers, subscriptions or host calls. `installation/required.ts` composes startup participants.
