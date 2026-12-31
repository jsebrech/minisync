Contributing
============

Development requires Node 22.6 or later. TypeScript runs directly (`--experimental-strip-types`), so the tests need no build step.

```
npm install
npm test
npm run build
```

Commands
--------

- `npm test` runs the tests, `npm run test:coverage` adds a coverage report.
- `npm run typecheck` checks types (including the tests), `npm run lint` lints.
- `npm run build` builds the bundles in `dist/` (`minisync.js`, `minisync-mirror.js`, their minified versions, and the types).
- `npm run test:dropbox` runs the Dropbox store tests against a real Dropbox account, using the `DROPBOX_ACCESS_TOKEN` from a `.env` file (see `.env.example`).
- `npm run test:nextcloud` runs the Nextcloud store tests against two real servers in containers, in Node and in Chrome, and removes the servers it started. It needs Docker or Colima, and Chrome (put its path in `CHROME_PATH`, for example in `.env`, if it isn't found). `NEXTCLOUD_IMAGE` picks another version, such as `nextcloud:32.0.15-apache`.
- `npm run nextcloud` starts those servers and leaves them running, and prints the addresses and users. `npm run nextcloud -- stop` removes them.
- `npm run fuzz` runs a randomized convergence test of peers, mirrored pages (`--tabs`) and observers. It prints the first run that diverges, minimized, and how to replay it.
- `npm run bench` measures delta sizes, merges, streams and selections.

Devcontainer
------------

`.devcontainer/` defines a container with everything above plus the coding agents, for working with Vibe or Claude Code inside it. Open the folder in VS Code and run **Dev Containers: Reopen in Container**.

- The image has Node 22, git, Chromium and a current Docker CLI; `postCreateCommand` runs `npm install` and installs the agent-browser skill.
- Vibe (CLI and VS Code extension), Claude Code (CLI and extension) and agent-browser are installed. Sign in once with each account; the sign-ins persist across rebuilds on named volumes.
- Inside the container Vibe runs with auto-approve (`VIBE_DEFAULT_APPROVAL_POLICY` in `devcontainer.json`); on the host it asks as usual. Claude Code uses its default auto mode.
- `node_modules` is a container-local volume: after adding a dependency on the Mac, run `npm install` inside the container too.
- The Docker socket is mounted so `npm run test:nextcloud` works inside. An agent in the container can therefore drive the host's Docker daemon and reach whatever Colima mounts into its VM — with the default Colima setup that includes the home folder, `.env` and `.git`. This risk is accepted; only open trusted repositories in the devcontainer.

Changing merge or sync behaviour
--------------------------------

The fuzzer is the main protection against peers that don't converge. A change to merging, syncing, streams or the mirror is done when:
- `npm test`, `npm run typecheck` and `npm run lint` are clean;
- `npm run fuzz -- --runs 1000` reports 0 diverged with each of `--clock tick` and `--clock same`, in `--mode serial` and in `--mode concurrent`;
- `npm run bench` shows no regression.

Write a failing test first for what you fix or add.

Code and docs
-------------

- `tsconfig` has `erasableSyntaxOnly`: no enums, namespaces or parameter properties. Imports use `.ts` extensions. Indentation is 4 spaces (2 for JSON and YAML).
- `tests/` mirrors `src/`, with helpers in `tests/support/`, the fuzzer in `tests/fuzz/`, the live Nextcloud tests in `tests/nextcloud/` and the bench in `tests/bench/`.
- The readme documents the public API. `docs/design.md` has the storage design and how merging, streams and the mirror work inside, `docs/mirror-server.md` the guide for authorities and transports, `docs/cloud-stores.md` the guide for syncing through cloud drives, and `docs/ui-recipes.md` the framework recipes. Update them when behaviour changes.
