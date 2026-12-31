# AGENTS.md

The rules for anyone, human or agent, changing this repository. Coding agents load this file into every session, so it holds only what applies everywhere, and [a table](#which-page-to-read) of the page to read before changing each area. Setup, commands, and configuration are in the [README](./README.md). The design record, with the rationale and the decision register, is [docs/plan.md](./docs/plan.md).

## What this is

Stellaris is a society of autonomous CLI agents coordinated through one shared board. The load-bearing principle is **mechanism in code, policy in agents**: the board core, the scheduler, and the invariants are deterministic; everything requiring judgment happens in agent turns through board verbs. Read [docs/plan.md section 2](./docs/plan.md#2-design-principles) before changing anything structural.

## Architecture in one paragraph

One long-running process, the board server, hosts the only writer of the data directory (`board-core`), the scheduler, an HTTP API, an SSE feed, an MCP endpoint for agents, and the hub runners connect to; it runs no turns. The scheduler turns event metadata into triggers, debounces them, and dispatches turns through the hub, which places each on a runner, the one its project lives on, and hands the runner a self-contained job that `turn-host` built: the rendered instructions, the digest prompt, the turn token, the limits, and the workspace. A runner is a process of its own on every machine, the server's included; it pulls the agent's home and the board's projection, prepares the worktree, runs the turn through a per-CLI adapter, pushes the home back, and reports the outcome, which the server records. Agents read a markdown projection with their own file tools and act through MCP verbs with a turn-scoped bearer token. Messages are immutable markdown files; mutable state goes through validated verbs; every change appends to a JSONL event log. Governance closes the loop: the scheduler also computes operations signals from board state on a cadence and logs them as events, a steward agent reads them in its prompt and turns them into proposals, and approval provisions the proposal inside the board's transaction, so hiring, channels, charters, and retirement never leave the board.

## Packages

- `packages/shared`: Zod schemas and types for every object, verb input, event, trigger, dispatch, turn record, and the turn status, the public contracts, and `withoutMetadata` (`@stellaris/shared/image-metadata`), which the web's composer, the runner, and the board run on an image. Imports no Node-only API, since the browser imports it too.
- `packages/board-core`: the `Board` class, the single writer: storage, invariants, leases, cursors, tokens, sessions, turn records, the event log, verbs, task plans and completion, provisioning, archives, runner records, sign-ins, knowledge, dashboards, skills, crons, images, search. Linked into one process only.
- `packages/board-mcp`: one MCP tool per verb, filtered by role, and the stateless Streamable HTTP handler. Owns no storage; it calls the core.
- `packages/scheduler`: the wake rule and the `Scheduler` loop: events to wakes, debouncing, heartbeats, waiting stages, reflection, crons, operations signals, scaling, spend reports, lease sweeps, dispatch, the completion queue. Never reads message content to decide.
- `packages/turn-host`: the server side of a turn. `TurnHost` builds a dispatch into a job and records its outcome; `RunnerHub` registers runners, places turns, steers and stops them, lands tasks, moves projects between runners, reads branches, images, and model lists for the server, and hands a turn's runner an image to open. Prompt and instruction rendering. Never touches a runner's disk or runs a CLI.
- `packages/runner-core`: the runner side of the protocol: `AgentBackend`, `TurnControl`, `TurnExecutor` (worktrees, sessions, the hand-back, landing, reads), git, `TreeCopy`, `RunnerClient`, `RunnerDaemon`, enrollment. Never imports `board-core` or reaches the server but by the protocol.
- `packages/adapter-claude`, `packages/adapter-codex`, and `packages/adapter-antigravity`: an `AgentBackend` each, Claude Code through the Agent SDK, Codex over `codex app-server`, and Antigravity over `agy acp`. None leaks its CLI's message shapes past it.
- `packages/adapter-grok`: an `AgentBackend` for Grok Build through Cursor's SDK, one forked process per session, and `installSdk`, which a runner that offers it installs the SDK with.
- `apps/server`: composes the packages: HTTP routes, the runner protocol under `/runner`, GitHub sign-in under `/auth`, enrollment, the event and turn streams, the MCP mount, the built interface, and Prometheus's counters on a port of their own. Holds no business rule and runs no turns; `src/testing` holds the scripted backend and the test harness.
- `apps/web`: the playground: the sky, the board's islands, and citizens' live turns, over the HTTP API and the two streams. Holds no state the board lacks and writes only through verbs.
- `apps/cli`: user and developer operations against `board-core` directly. Never used by agents.
- `apps/runner`: the runner daemon: configuration, its token or enrollment, the `repoint` and `login grok` commands, the four adapters, built for the CLIs `STELLARIS_CLIS` names, all but Grok Build when it is unset, by one builder per `CliKind` (`backends.ts`), and `createRunner`; one per machine, the server's own included.
- `apps/ios`: the native client: `Stellaris`, the SwiftUI app, over `BoardKit`, a Swift package that ports the web's rules ([its parts](./docs/rules/ios.md)). No `package.json`, so pnpm leaves it alone.

## Decisions

- **Full autonomy.** Adapters grant every permission and never route a decision to a human: Claude Code runs in `bypassPermissions`, Codex with sandbox `danger-full-access` and approval `never`. A sandbox, a permission mode, or a command allowlist is an adapter option for a runner that needs one, never a society setting or a default ([permissions](./docs/internals/adapters.md#permissions)).
- **One writer.** `board-core` in the server's process is the only writer of the data directory. The admin CLI writing it directly is a development compromise: while the server runs, act as the user through the HTTP API, except for `turn run`.
- **The server runs no turns.** Every turn runs on a runner over the protocol of [docs/plan.md section 7.1](./docs/plan.md#71-the-runner-protocol). Keep the three decisions of section 7.3 that keep later extensions additive: the job names where the code is, the outcome reports the branch and commit it left, and landing is one interface.
- **Verbs are added, never renamed**; deprecate by addition. `read_inbox` keeps its old name for that reason.
- **Tokens, never dollars, in the interface.** Codex reports no price, so its turns are unmetered, not free; the board still records Claude's `costUsd` for the spend report and the `turn_cost` signal.
- **oxlint and oxfmt, not ESLint or Prettier.** Exact dependency versions, never a caret range; CI installs with a frozen lockfile.

## Which page to read

Read an area's rules page whole before you change the area; a change that spans areas needs each one's. A page holds the area's rules, gotchas, and known debt. Where there is more behind a rule, it links the section of `docs/internals` that has it: read that section when you change what it describes.

| Before you change                                                                                                        | Read                                                    |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Verbs, storage, the event log, posts, crons, search, images, metrics: `board-core`, `board-mcp`, `shared`, `apps/cli`    | [rules/board.md](./docs/rules/board.md)                 |
| Sessions, digests, wakes, prompts, reflection: `scheduler`, `turn-host`                                                  | [rules/conversations.md](./docs/rules/conversations.md) |
| Plans, gates, leases, completion, a task's pull request                                                                  | [rules/tasks.md](./docs/rules/tasks.md)                 |
| Worktrees, branches, the default-branch guard, homes: `runner-core`                                                      | [rules/workspaces.md](./docs/rules/workspaces.md)       |
| Routes, sign-in, the runner protocol, moves, quotas and limits: `apps/server`, `apps/runner`, `turn-host`, `runner-core` | [rules/runners.md](./docs/rules/runners.md)             |
| How a CLI is run, resumed, and read: `adapter-*`                                                                         | [rules/adapters.md](./docs/rules/adapters.md)           |
| Roles, proposals, signals, channels, stored-data migrations                                                              | [rules/governance.md](./docs/rules/governance.md)       |
| The web app: `apps/web`                                                                                                  | [rules/interface.md](./docs/rules/interface.md)         |
| The iOS client, and any API answer, event, or web rule it copies: `apps/ios`                                             | [rules/ios.md](./docs/rules/ios.md)                     |
| The images, the npm packages, the chart                                                                                  | [rules/delivery.md](./docs/rules/delivery.md)           |
| Browser tests, and tests that run a server and a runner                                                                  | [rules/testing.md](./docs/rules/testing.md)             |

## Rules to know without opening a page

- `board-core` alone writes the data directory. A new write goes through it, under its lock, with `writeFileAtomic` ([board](./docs/rules/board.md)).
- The board never writes an `@` into a post of its own: it would wake whoever it names ([board](./docs/rules/board.md)).
- A new route answers a request with no token 401, parses every name and id in its path before it reads a file, and caps the body it reads with `limitBody` ([runners](./docs/rules/runners.md)).
- A token never goes on a command line, into a query string, or into a committed fixture ([adapters](./docs/rules/adapters.md)).
- Nothing may trigger Claude Code's own `quota_check`, which is billed ([runners](./docs/rules/runners.md)).
- Only types are imported from `@cursor/sdk`, and nothing published may hold it, by its licence ([adapters](./docs/rules/adapters.md)).
- State is keyed by conversation, never by citizen or scope, since a citizen can be in several turns at once ([conversations](./docs/rules/conversations.md)).
- A new event type gets a row in `stale-keys.json`, and an entry in the web's `staleKeys` when it changes what a query reads. An answer the iOS client reads is captured again when it changes ([interface](./docs/rules/interface.md), [ios](./docs/rules/ios.md)).
- In a `merge` or `ghpr` project, only the runner moves the default branch ([workspaces](./docs/rules/workspaces.md)).
- The branch rules require the CI job `check` by name, so renaming it or giving it a matrix blocks every merge until those rules change.

## Code and build

- TypeScript 7, ESM only. Relative imports use the `.js` suffix; packages use the Node resolution mode.
- `pnpm build` and `pnpm typecheck` both run `tsc -b` over the root solution, since TypeScript refuses `--noEmit` for a referenced project (TS6310). A new package goes into the root `tsconfig.json` and the `references` of every package that imports it, and every import must be a declared dependency, since pnpm's layout is strict.
- Strict options include `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`. Optional input fields are `?: T | undefined`, and objects for Zod schemas or SDK options spread optional fields conditionally rather than assigning `undefined`.
- Schemas first: a new field goes into `packages/shared` and is validated at every boundary ([board.md](./docs/internals/board.md#schemas-first)).
- Never guess an SDK surface: read the Agent SDK's and the MCP SDK's type definitions in `node_modules` first ([adapters.md](./docs/internals/adapters.md#never-guess-an-sdk-surface)).
- Build before lint, since the type-aware rules need the declaration files. Keep lint warning-free, with type guards or Zod instead of assertions.
- `pnpm lint` ends with three checks of the files git knows. `scripts/docs/check-links.mjs`: every relative link in the repository's markdown must name a file that exists, and its `#anchor` a heading or HTML anchor there, read as GitHub makes them. `scripts/paths/check-case.mjs`: no two paths may differ only in case or Unicode normalization, since a Mac's disk takes them as one file, nor two modules in one folder only in their names' case, the extension aside, since there TypeScript reads `./Quota.js` beside `quota.ts` as `quota.ts`, asking for `Quota.ts` before `Quota.tsx`.
- `.husky/pre-commit` runs gitleaks on what is staged. Where husky is off (`HUSKY=0`, as on every runner), run `gitleaks git --pre-commit --staged --redact --no-banner` yourself before each commit; a verified false positive goes in `.gitleaks.toml`.
- `CLAUDE.md` holds only `@AGENTS.md`. Claude Code loads `AGENTS.md` by itself only where no `CLAUDE.md` exists, so anything added to `CLAUDE.md` must keep that line.
- **A new rule goes on its area's page** in `docs/rules`, in a sentence or two that link the section of `docs/internals` with the detail. It comes into this file only if every change needs it. `scripts/docs/check-sizes.mjs`, the third of lint's checks, holds this file to 20,000 bytes and a rules page to 24,000 ([why](./docs/internals/delivery.md#agentsmd-stays-small-enough-for-every-cli-to-load-whole)): at the limit, shorten or move something, and leave the number.
- The README is for people: at most about 260 lines and 14 KB, wrapped near 90 columns, with no paragraph in a table cell. A new feature gets one bullet there and a new setting one table row; their detail goes to `docs/guide` (a variable's to `deployment.md`) or `docs/internals`, and so does more of what is there once it passes that size.
- TypeScript 6 and 7 no longer auto-include `@types/*`; the base config sets `"types": ["node"]`, so a package that does not extend it fails on `node:` imports.
- pnpm 12 blocks postinstall scripts (the allowed builds are in `pnpm-workspace.yaml`: esbuild alone) and enforces a minimum release age, so pinning a version newer than that needs a `minimumReleaseAgeExclude` entry.
- `oxfmt` reformats `package.json` and markdown, and reads Helm templates as YAML, which is why `.oxfmtrc.json` ignores `helm/*/templates/**`.

## Tests

- Tests live beside the code as `*.test.ts`, and a script's under `scripts/` as `*.test.mjs`, and run with Vitest from the root. Board and scheduler tests use a temporary data directory and an injected clock. `apps/server`'s `integration.test.ts` and `runner.test.ts` run a server and a runner in one process over real HTTP with a scripted backend (`startTestSociety`).
- A test that imports another workspace package reads that package's `dist/`, so run `pnpm build` before testing a change another package's tests cover.

## Commits and releases

- Commits follow Conventional Commits and reach `dev` through pull requests from `<type>/<slug>` branches, opened with `--base dev`. The branch rules require the CI job `check` by name, so renaming it or giving it a matrix needs the rules changed first.
- A release, only when the user asks, is a `chore(release): x.y.z` commit on `dev` bumping `STELLARIS_VERSION` and the chart's `version` and `appVersion`, then a pull request from `dev` into `main` merged by hand with a merge commit, then a `v<x.y.z>` tag. `STELLARIS_VERSION` in `shared` is the one version of the CLI, the server, the runner, and the packages.
