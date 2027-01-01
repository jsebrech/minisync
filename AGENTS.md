# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

minisync is a library, without dependencies, for P2P synchronization of a JSON document between clients, without a central server. It is built as ESM bundles: `dist/minisync.js` (the Document, merging and storage) and `dist/minisync-mirror.js` (the Mirror, for tabs, without the merge code).

## Commands

Development needs Node 22.6 or later. TypeScript runs directly through `--experimental-strip-types`, with no build step for tests.

- `npm test`: all specs (`tests/**/*.spec.ts`, `node:test` and `node:assert/strict`).
- A single spec file: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/syncable.spec.ts`.
  Add `--test-name-pattern="..."` for a single test.
- `npm run typecheck`, `npm run lint`, `npm run build`, `npm run test:coverage`.
- `npm run test:dropbox`: Dropbox store tests against a real account (`DROPBOX_ACCESS_TOKEN` in `.env`).
- `npm run test:nextcloud`: Nextcloud store tests against two real servers in containers (needs Docker or Colima), in Node and in Chrome (`CHROME_PATH`, can be in `.env`). It removes the servers it started. `npm run nextcloud` starts them and leaves them running, and `npm run nextcloud -- stop` removes them. `NEXTCLOUD_IMAGE` picks another version: run it on 32 and 34 too before a release.
- `npm run fuzz -- --runs 1000 --clock tick|same --mode serial|concurrent [--tabs 0|2] [--moves 0.2] [--joins 0.03] [--crossing 0] [--skew 90] [--seed N] [--run N] [--print]`: randomized convergence test with three clients. With `--tabs 2` (the default) client A is an authority with two mirrored tabs over an unreliable network (delays, dropped connections, lost sends and replies, saves and restarts of the authority, tabs closing), and A and B have observer mirrors; `--tabs 0` runs without them and replays seeds recorded before the tabs (seeds of `--tabs 2` recorded before the faults don't replay). `--joins` is the chance per step that a client is replaced mid-run by a new one created from a full snapshot (its own: a rejoin; another's: a new device), with tabs never A; `--joins 0` replays seeds recorded before the joins. `--crossing` is the chance per step (in concurrent mode) that two clients both generate changes before either applies them (crossing messages), and also checks at the end of a run that A and B converge through crossing messages only; `--crossing 0` (the default) replays seeds recorded before it. It minimizes and prints the first run that diverges (removing network steps first, then tab steps, then peer steps), and the layer it diverged in (observer, tab or peers), and names the run: `--seed N --run N` with the same other options replays that run alone. Seeds replay only across fuzzer versions that draw the same steps: tab edits now refuse moves into the moved object itself, so `--tabs 2` seeds recorded before that change don't replay (`--tabs 0` seeds still do).
- `npm run bench`: delta sizes and merge times for outline-shaped documents (an array of rows, and a map of rows), and the cost of streams and selections on a Document and a Mirror (none, one stream, one fanned out to 1000 subscribers, one selection, and 1000 selections), and of debug logging in a merge.

**The gate for a change to merge or sync behaviour:** `npm test`, `npm run typecheck` and `npm run lint` are clean; `npm run fuzz -- --runs 1000` (with tabs: the default `--tabs 2`) reports 0 diverged in all four combinations of `--clock tick|same` × `--mode serial|concurrent`, and also with `--mode concurrent --crossing 0.3` for both clocks; and `npm run bench` shows no regression.

## Code conventions

- `tsconfig` has `erasableSyntaxOnly`, so no enums, namespaces or parameter properties (use `as const` objects, as `ObjectDataType` does). Imports use `.ts` extensions.
- Indentation is 4 spaces (2 for JSON and YAML).

## Architecture

**The document and its objects.**
- `Document` (`src/document.ts`) holds the client's own bookkeeping:
  - The document version, which counts up per client and is only meaningful to that client.
  - The client id.
  - `remote: ClientState[]`, with per remote client `lastReceived` (their version I have) and `lastAcknowledged` (my version they confirmed).
  - Peers: a copy of the list in the master index, and those not written there yet (`unsaved`).
- `getChanges(fromVersion?)` and `applyChanges(changes)` are the whole sync protocol. The changes object format is
  versioned (`FORMAT_VERSION`, shared with the index files of a store), and other versions are rejected.
- `Syncable` and `SyncableArray` (`src/syncable.ts`) wrap the plain data. Every object and array carries its state inline as `_s` (`State` in `src/types.ts`).

**Logging.** Everything is logged through `log()` (`src/helpers/logging.ts`), which makes the details only when they
are logged. A message is a fixed text, and details never have content (values, key names, names, links), except `error`. Logging
must not change anything: read the state directly, as `getClientID()` and the like make what is missing. During a merge
`Document.logConflict` collects the conflicts.

**Storage** (`src/storage/`):
- `LocalSync` saves to and restores from a device-local `Store` (localStorage, IndexedDB, memory).
- `RemoteSync` saves to `RemoteStore`s (Dropbox, Nextcloud, memory) in the folder layout of `docs/design.md`: a master index, then a client index per client, then part files. Files are read by their path in the document's folder, in the user's own store or behind the link of a shared document. A store has to pass the contract suite (`tests/support/store-contract.ts`), on a fake of its provider (`tests/support/fake-dropbox.ts`, `fake-nextcloud.ts`) and on the real one.

**Tests.** The top level of `tests/` holds only specs, laid out like `src/`; code that isn't a spec goes in a
folder named for what it does: `support/` (`test-utils.ts` has helpers such as `setClientID`, and
`log-keeper.ts` keeps what is logged, `store-contract.ts` is the suite that every `RemoteStore` runs, `fake-dropbox.ts` and `fake-nextcloud.ts` are the providers in memory, and `memory-transport.ts` has the in-memory authority, network and transport that the Mirror's specs and the fuzzer run
against, its header explaining how they fit together), `fuzz/` (`main.ts` is the fuzzer, `peers.ts` its peer actions, `tabs.ts` the tabs, observers and their invariants),
`nextcloud/` (`main.ts` runs the live tests, `server.ts` the containers, `browser.ts` and `page.ts` the check in Chrome)
and `bench/` (`main.ts`). The fuzzer is the main protection against divergence: run it after any change to merging.

## Working in this repo

- `plans/` holds design plans for upcoming work. Read the relevant one before starting on a feature. Plan files should be named based on the feature they describe.
- `docs/design.md` has the storage design and its gotchas, how merging works and the changes format, and how streams, the published tree and the mirror's reconciliation work. `docs/mirror-server.md` is the guide for authorities and transports, with the stream message format and the ops a mirror sends (its sketches were checked in a browser once; recheck them when the mirror or the transport rules change). `docs/cloud-stores.md` is the guide for apps that sync through cloud drives: the login, the sharing recipes, and what a store has to do. The readme documents the public API, the JSON limits and how conflicts resolve; `docs/ui-recipes.md` has the framework recipes. Update them when behaviour changes.

## Git

Don't do git commits or pushes unless asked.
