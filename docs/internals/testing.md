# Testing

How the tests are laid out, what makes them slow or flaky, and the probes that check what a test cannot. [AGENTS.md](../../AGENTS.md) and [rules/testing.md](../rules/testing.md) state the rules in short; the commands are in the [README](../../README.md#run-build-test), and CI's chain is on [delivery.md](delivery.md#ci).

## Running the checks

### Run them in a clean environment

`env -i HOME="$HOME" PATH="$PATH" TMPDIR=<folder of your own> LANG=C.UTF-8 HUSKY=0 <command>` runs a check with nothing from the calling shell but what it needs: no `NODE_ENV` (below), no token a turn holds, and the test temp folders in a folder of your own. `HUSKY=0` keeps husky's install out of the clone's configuration (see [the default-branch guard](workspaces.md#a-merge-projects-default-branch-moves-only-by-the-runner)).

### `NODE_ENV=development` makes a development bundle

`apps/web`'s `build` is a plain `vite build`, so with `NODE_ENV=development` in the environment it bundles React's development build, larger and with `jsxDEV` in many chunks. For a size or bundle comparison, or an e2e run meant to match CI, build with `NODE_ENV=production pnpm build:web`, set on that command alone: exported, it makes `pnpm install` skip the devDependencies.

### What a run leaves

Build output is ignored (`dist/`, `build/`, `*.tsbuildinfo`, `release/`, `node_modules/`), and so are Playwright's `test-results/` and `playwright-report/`. `git status --short --ignored` lists what a run left, and `git clean -fdX` removes it.

## Where tests live

### Tests live beside the code

Tests live beside the code as `*.test.ts`, and a script's under `scripts/` as `*.test.mjs`, and run with Vitest from the root. `board-core` and scheduler tests use a temporary data directory and an injected clock. `apps/server/src/integration.test.ts` and `runner.test.ts` run the whole loop with a scripted backend standing in for the CLI, on a server and a runner in one process talking the runner protocol over real HTTP (`startTestSociety` in `apps/server/src/testing/harness.ts`). The interface's browser tests are `apps/web/e2e/*.spec.ts`, run by Playwright against the built interface with every `/api` request answered by the fake board in `e2e/board.ts`; a new write the interface makes needs a fake there, and anything unanswered gets a 404 rather than reaching a board. The exception is Phase 7's exit test, `e2e/society.spec.ts` in the `society` project, which starts a board server and a runner of its own for each test (`startSocietyServer` in `apps/server/src/testing/society-server.ts`, imported from the server's build) on a fresh society with the scripted backend: each scripted turn waits at a checkpoint until the test posts `/test/release` for its citizen, and the test reads the sky through its copy for keyboards and screen readers, whose task entries (`markLabel` in the sky model) name the stage, the phase, the holder, and the link. `e2e/resend.society.spec.ts`, whose name the `society` project's match takes too, starts one the same way to put a proxy between the page and the board, which loses the first post's answer after the board has stored it: Chromium sends a post again by itself only when the connection it lost the answer on was one it reused, which no route the fake board answers can stand for.

### The iOS client's tests live in its package

BoardKit's Swift tests are in `apps/ios/BoardKit/Tests` and run with `swift test` or `xcodebuild`, not Vitest. `apps/server/src/ios-fixtures.test.ts` captures the answers they decode, the web's `events.test.ts` and `governance.test.ts` run the case tables they share, and the web's sky tests write the sky's tables they run ([ios.md](ios.md)).

### A test that imports another workspace package reads its build

Vitest runs each package's own tests from source, but a test that imports another workspace package, as `apps/server`'s tests import `@stellaris/runner-core` and every package imports `@stellaris/shared`, reads that package's `dist/`, since every package's `exports` point there. So a change in `packages/*/src` that only another package's tests cover reaches them only after `pnpm build`, and a test run without one tests the old build.

### Vitest hides what passing tests print

Vitest 5 shows no console output from a test that passes; pass `--silent=false` to see a probe's `console.log`.

## Timeouts and load

### Every test and every hook gets 30 s

`vitest.config.ts` sets `testTimeout: 30_000` for the whole suite rather than per test, since which tests run past Vitest's 5 s default, most of them git-heavy, depends on the machine's load. The slowest in a run of the whole suite on a 4-CPU machine at load 13 to 27, its disk busy with other work, was one in `adapter-claude`'s `token.test.ts` that starts Claude Code: 20.7 s, and 0.4 s in CI. The slowest in that CI run was one in `runner.test.ts` that keeps a task's branch for its stage's holder: 7.2 s, and 14.5 s on that machine. The configuration sets `hookTimeout: 30_000` for the same reason, since a `beforeEach` that creates a board and its citizens runs git too: `prometheus.test.ts`'s ran past Vitest's 10 s default on that machine at load 17 to 38. A test or a hook that times out under load is no regression until the base's version, run beside it at the same load, passes.

### A wait for a turn to start takes `TURN_START_WAIT`

A test that waits, with `vi.waitFor` or `expect.poll`, for a turn on a test society's runner to reach its CLI passes `TURN_START_WAIT` from `apps/server/src/testing/harness.ts`, 10 s, rather than Vitest's 1 s default. Before the CLI starts, the runner pulls the board's copy, clones the citizen's home from the server on the citizen's first turn there and fetches it after, and prepares the project's repository and worktree, all git processes. Timed phase by phase on a 4-CPU machine, a citizen's first turn on a fresh test society reached its CLI 0.5 to 1.9 s after `run` at load 2.2 to 2.7, most of it the home's clone, and 1.6 to 2.3 s with the test's process on one CPU shared with seven busy loops; its second turn took 0.2 to 0.3 s at that load. So a 1 s wait for a first turn failed even at load 2.4, in two runs of three. 10 s is about four times the slowest start measured, and leaves the test's 30 s to report the wait's own assertion when a turn never starts. No other wait takes it, so a stop, a job's arrival, or a connection that stalls fails within its own wait's timeout: Vitest's 1 s, `JOB_ARRIVAL_WAIT` for a job's arrival, `RECONNECT_WAIT` for a runner's reconnect, or the longer timeout a few waits set for what they wait on, as a board copy's sync.

A failed wait in `runner.test.ts` for a `LoggedBackend` turn also times out the `afterEach` hook at 30 s, since `society.stop()` waits for the turn the backend never ends; the wait's error is the one to read.

### A wait for a job to arrive takes `JOB_ARRIVAL_WAIT`

A test that waits for a turn's job to reach its runner passes `JOB_ARRIVAL_WAIT` from the same file, 10 s: a test society's runner listing it in `runner.turns`, or a stand-in attached to the hub (`hub.attach`) receiving it. Before the job is sent, the server places the turn and opens it, reading the citizen's records and digest from the board's files and writing the turn's start. Timed from `run` to the job's arrival on a 4-CPU machine, 66 arrivals took 12 to 201 ms at load 7.7 to 8.1, and 110 took 11 to 437 ms beside the repository's own tests in a loop (load 6.5 to 21.8, the disk's pressure 26 to 64%). With four busy loops and a disk writer flushing 128 MB every 2 s added (load 15.5 to 25.5, pressure 42 to 81%), 10 of 108 took over 1 s and the slowest 8.5 s, while waits that take `TURN_START_WAIT` timed out there too. A 1 s wait for one failed once in a full run at load 13. 10 s covers the slowest arrival measured, and is what `TURN_START_WAIT` gives the turn start that a job's arrival is part of.

### A wait for a runner to connect again takes `RECONNECT_WAIT`

A test that waits for a runner of a test board's server to connect again passes `RECONNECT_WAIT` from the same file, 10 s, whatever ended the runner's stream: a rename, its network's return, or its own check of a stream gone quiet, as in the test that has its runner say hello every 100 ms and waits for two more hellos. The runner waits out its retry delay, 50 ms for `startTestSociety`'s runners and doubling with each try that fails while its network is down, checks its git identity with `git config`, and says hello; the server answers the hello once it has written the runner's record, and writes it again as the stream opens. Timed on a 4-CPU machine from a rename's answer, the runner took its new name in 58 to 66 ms idle and in up to 593 ms beside the server's and the packages' tests, where the server took up to 285 ms over the hello, nearly all of it the record's write; with a disk writer beside them as well, one took 4.6 s, and a 1 s wait for the name failed in 2 of 10 runs. 10 s is what the waits for a runner back from an outage already had, which also covers a retry delay grown while it was away.

### A test that stops work at a point waits for that point

A test that stops or aborts work once the work has reached a point, as `packages/runner-core`'s `board-sync.test.ts` stops a sync once its first try has failed, waits for what reports that point, never a fixed time. A sync's try writes the copy's state file before it asks for the stream and again as it fails, before the failure is reported, and beside the suites a loaded disk held one of those writes past the 50 ms the test once slept in 4 of 2,600 runs, so the abort landed first and no failure was ever reported.

### `pnpm test -- --testTimeout=…` keeps the configured timeout

pnpm passes the `--` on to Vitest, which ignores every option after it. Write `pnpm test --testTimeout=60000` or `pnpm exec vitest run --testTimeout=60000`.

### The resident-session test in `runner.test.ts` fails under heavy load whatever the timeout

It runs with `residentIdleMs: 1_000`, so when more than a second passes between its first two turns the session idles out and starts again, and `backend.starts` holds two entries where it expects one. Run it alone at a lower load before reading it as a regression.

### A test that times out can leave its temp folder

Its body goes on running after Vitest gives up on it, so its cleanup races the test's own writes, may fail with `ENOTEMPTY`, and leaves the `stellaris-*` folder in the temp directory. Point `TMPDIR` at a folder of your own and delete it after the run.

### A browser test that races one of the page's timers runs on the page's clock

A real wait between two presses stretches under load. The red Remove takes no press for its first 500 ms, and `runners.spec.ts` pressed the bin twice 150 ms apart with `page.waitForTimeout`, which a loaded machine can stretch past 500 ms, so the second press would remove the runner. With that wait raised to 600 ms, standing in for the load, both of its tests failed. They now install Playwright's clock before the page loads (`page.clock.install()`), stop it once the page has loaded, and move it between the presses with `page.clock.runFor`. With 600 ms of real time added between the presses, they pass.

- `pauseAt` refuses a time the clock has passed, and the page's clock runs on while the test asks, so `stopClock` in `runners.spec.ts` stops it a few seconds ahead of the page's own `Date.now()`.
- A stopped clock fires no timer, and TanStack Query hands the board's answers to the view with `setTimeout(0)`, so stop it only once the page has loaded, and resume it (`page.clock.resume()`) before a step that waits for an answer to show. In a probe, `/runners` loaded on a stopped clock showed no heading after 3 s, its heading but none of its rows after a `runFor(10)`, and its three rows once resumed. A request leaves without a timer, so a press that sends one still reaches the fake board while the clock is stopped.
- A test that waits out a poll jumps the clock with `page.clock.fastForward`, which fires each timer that falls due once. `runFor` fires every timer in between, the sky's every frame among them: `runFor(60_000)` outlasted the 30 s test limit at a load average of 5 to 10 on 4 CPUs, where `reads.spec.ts`'s test of a polled read's note takes 2 to 3 s with `fastForward`.

## Scheduler and server tests

### The scheduler test's fake runner records turns only when asked

`setup({ record: true })` makes it write turn records through the board on the injected clock; the reflection test needs that because the cadence reads `last-turn.json`. Other tests leave it off, so their idle-member and spend signals stay as they were.

With records on, every turn the fake runs restarts its member's idle clock, and two kinds come uninvited. A member that has worked since its last reflection gets one at the next `reflectionMs`, a day by default. A mention stays unread, since the fake moves no cursor, so the member's heartbeat wakes it again at every pass. The idle-member tests therefore push reflections out (`OFF_REFLECTION`) and give a member its turn with `requestWake`, not a mention.

### Timestamps in the reflection rule come from two clocks

The scheduler compares a turn record's `endedAt`, written by the runner, with its own `lastReflection`. In production both are wall time; a test that advances an injected scheduler clock while the runner uses wall time sees every later turn as older than the last reflection, which is harmless there but explains a missing dispatch.

### A scheduler test harness must run the onboarding turns to completion first

With a concurrency cap of one, a leftover onboarding dispatch merges with a later mention and swaps the expected order.

### A runner's disconnect is recorded after its stream closes, so stop the hub before deleting a society

The server notices a closed stream asynchronously and then writes the runner's state and a `runner.changed` event. A test that stopped its runner and removed the data directory at once failed one run in three with `ENOTEMPTY` on `events/`; `RunnerHub.close` marks every stream closed and waits for the disconnects under way, and the test harness and the server's shutdown call it.

A connection is written late too. The stream's answer is chunked, and `@hono/node-server` sends a chunked answer's headers before any write. So the runner counts its stream open, and its `start()` resolves, while `RunnerHub.attach` is still writing the runner's record. The enroll test in `runner.test.ts` started a runner, stopped it, and went on. Its cleanup's `rm` failed with `ENOTEMPTY` on the data directory itself about once in 60 CI runs, and in 40 of 200 repeats at a load of 10 to 12 on four cores. In each failure that write, its `rename` held about 100 ms by the disk, landed during the `rm` and created `events/` again. `close` now waits for the connections under way too, and the same 200 repeats passed.

### A stopped runner's last hello can still land, so a stand-in takes a name of its own

A stop gives up the runner's hello on the runner's side only ([shutdown](runners.md#shutdown-waits-for-running-turns-and-the-port-stays-bound-until-then)). A hello the server has already taken can still write the runner's record, and its seat on the hub, after `stop` resolves. It writes nothing once a later hello under that name has taken its place, as a stand-in's call to `RunnerHub.register` does ([the order](runners.md#a-hello-writes-nothing-once-the-runners-next-one-has-arrived)), but one still in the server's HTTP layer reaches the hello route only after that call, so it counts as the later and writes over the stand-in's. Nothing on the hub or the board says whether one is still to come. A test that stops a runner and then sends a hello of its own through `RunnerHub.register` therefore registers that stand-in under a runner name of its own, never the stopped one's.

The tests of what a hello reports, the git identity and the CLIs' gaps, once sent the stand-in as `laptop`, the runner they had just stopped, which said hello every 100 ms. The CLI-gaps test failed in CI, and in 9 of 164 runs on a 4-CPU machine at load 3.4 to 11.5. In each of 6 failures traced, `laptop`'s last hello was written between the stand-in's hello and the reads after it, and across 41 traced runs that hello was written up to 333.5 ms after `stop` resolved. Held at the server and let go before each of the three reads after the stand-in's hellos in turn, it failed both tests in 10 of 10 runs at each, and none once the stand-in had a name of its own.

### CI's account has no git identity

Every runner a test society starts syncs its board copy as it connects, and the hub holds its turns until it is done ([a runner's sync](runners.md#a-runner-syncs-its-board-copy-as-it-connects-and-takes-no-turn-until-it-is-done)), so `startTestSociety` answers only once each has reported its copy synced, and `society.run` waits out a sync that held a runner as its placement began, as after a rename or a runner coming back, which the scheduler's next pass would place; a test of the sync itself passes `waitForSync: false` and watches the record and the scheduler, as `apps/server/src/board-sync.test.ts` does. A test that sends its own hello, through `RunnerHub.register`, names `boardSync: false`, a runner from before, unless it reports a sync.

A runner reports what its account lacks of a git identity in its hello, and a move refuses a new runner that lacks one, so a test whose runners must have one passes `gitIdentity` to `startTestSociety`, as `moves.test.ts` does. Every runner otherwise reads the test account's own, which is there on a developer's machine and missing on CI: PR #85's two-runner moves passed locally and were refused on CI. To see what CI sees, run the tests with `HOME` pointed at an empty folder, where git finds no global configuration.

### Claude Code will not wait on a foreground `sleep`

It refuses `sleep N && …` in the foreground ("use Monitor") and backgrounds long waits, and a background task dies with the CLI when a cold turn ends. A live test that needs a turn to stay busy waits with something else, such as `python3 -c "import time; time.sleep(30)"`. Interrupting a turn while a background task runs makes the CLI exit with code 1 once its input ends, which the adapter reports as the stop.

## Browser tests

### The exit test needs a society to itself

Playwright starts a `webServer` once per run, so `--repeat-each` copies on two workers once drove one society together, and later copies met the earlier ones' tasks. Each test starts its society server in the test process, on port 0, and the server's `stop()` closes every connection, because the page's event streams never end and `server.close()` would wait for them forever.

### The core's first seat is at the center of the sky

Sunflower packing puts the first citizen's seat at the core's center, so in the home view a click at the canvas's center opens that citizen, not the society. The drag test once asserted the society and passed only while the camera was still easing back after "Fit the whole sky", which put the click off the star; it failed about one run in ten. It runs with reduced motion now, so the camera lands without easing, but still on the scene's next frame, since `home()` only sets the mode: in the 0.2.0 release's CI the last click came in the same frame as "Fit the whole sky", hit the panned view, and opened nothing, about one run in fifty, so the test waits two animation frames before it.

### A same-document navigation does not reload the interface

`takeSignIn` runs once, before the first render, which is all the GitHub callback needs, since it arrives as a new document. A browser test that goes to an address differing from the current one only in its fragment stays in the same document and never reads it; `e2e/runners.spec.ts` goes to `about:blank` first.

### A URL's own `..` never reaches a route

The WHATWG URL parser resolves `.` and `..` segments, `%2E%2E` included, before a request leaves the client, so `/api/tasks/<id>/files/a/%2E%2E/b` arrives as `/files/b`. A test of the server's refusal of `..` has to hide the dot segments behind encoded slashes (`a%2F..%2Fb`), which Hono decodes into the path parameter that `BranchPathSchema` refuses.

### Running the suite

- `playwright.config.ts` serves the built interface on the fixed port 4174 with `reuseExistingServer: false`, so two runs on one machine collide (`http://127.0.0.1:4174 is already used`). To run beside another, copy the config into a folder outside the repo with a `node_modules` link to `apps/web/node_modules`, so it resolves the same `@playwright/test` as the specs (a config beside another copy fails with "Requiring @playwright/test second time"), and change `testDir` to the absolute path of `apps/web/e2e`, `outputDir` to that folder, the chromium project's `baseURL` and the `webServer` command to a spare port, with `cwd` set to `apps/web`; run `playwright test --config <that file>` from `apps/web`.
- The config's `webServer` runs a bare `vite preview`, which `pnpm test:e2e` puts on `PATH`; calling `playwright test` directly in a clean environment needs `apps/web/node_modules/.bin` on `PATH`, or the server fails with `vite: not found`.
- The `society` project starts board servers on port 0 of its own and imports the server's build, so it needs `pnpm build` first.
- Name a project as `--project=chromium`: `--project chromium citizens.spec.ts` reads the file as a second project name.
- `CI=1` gives `forbidOnly` and the `github` reporter, as on GitHub.

### Writing specs

- `locator.boundingBox()` waits out the whole test timeout for an element that never appears, so put an `expect(…).toBeVisible()` before it.
- `page.waitForLoadState("networkidle")` never settles, because the interface polls and streams. Wait for the DOM.
- `test.use({ launchOptions })` forces a new worker, which Playwright refuses inside a `describe`; put it at the top of the spec file, as `e2e/layout.spec.ts` does.
- The interface's `QueryClient` sets `refetchOnWindowFocus: false`, so focus events refetch nothing, and it polls `/api/scheduler` every 3 s, so a change in the fake board's working state shows within about 3 s.
- The router keeps a route's view mounted when only its params change. `ThreadView` and `ChannelView` key their whole stream by id, while `TaskView` and `ProposalView` key only their message list and a few parts by the subject's id (the task's top, and each view's box), so state a hook keeps in the view's own body carries from one task or proposal to the next, as when a blocker's link leads from one cached task to another. A part keyed by its subject takes a prefix (`top:<id>`, `box:<id>`), so no two siblings share a key: with the list's own key on a sibling, React kept the old list beside the new one, two lists with two jump buttons, which `scroll.spec.ts`'s walk from one proposal to another caught. The task's box has no keyed sibling and takes the prefix all the same.

### The fake board

- `fakeBoard` in `e2e/board.ts` answers every `/api` request; a `page.route` registered after it wins over it for the same address. `route.fetch()` sends a request to the network, which is the preview's closed port, not to the fake, so a different answer is an option on `fakeBoard`. It returns `writes`, the path and body of every request but a `GET` that reaches it (an upload to `/api/images` as its name and size), each recorded as the request arrives, before the fake answers.
- The interface parses every answer with the shared schemas, and one invalid item fails the whole list: a runner name over 32 characters (`NameSchema`) made `/api/runners` fail, and the runners view showed no Plan quota section and no error.
- To hold an answer back until the test says so, register a route after `fakeBoard` that awaits a promise and then calls `route.fallback()`, as `metrics.spec.ts` does, and let it go only after the checks of what the page shows meanwhile. A fixed delay only makes a race likely: a removal held 300 ms in `runners.spec.ts` came back before the next click under load, and the check that its button still waited failed 13 runs in 25 at a load of 16 to 38 on four cores. For a run of held requests, give each its own promise, made before the press that sends it and only once the last one's answer shows, so no request reads the next one's.
- Playwright's `click` and `press` don't wait for a request the press sends, so a test that asserts what the fake recorded after an action (`writes`, `stored`, `opened`) polls it, as `await expect.poll(() => board.writes.at(-1)).toEqual(…)` does, unless it has first awaited a change on the page that only that request's answer brings: a post shown from its answer, a box emptied or a form closed on success, a refusal's words, or what a read after the answer shows. A pending state such as `aria-busy` comes with the press, and tests that hold a request see it while the fake has recorded nothing, so it orders nothing. `tasks.spec.ts` read the last write once right after five presses, and one of those reads failed on CI, finding the post before the Approve's write. With every write held 1 s before the fake recorded it, those five failed and the rest of the chromium project passed; polled, they pass too. A check that a press sent nothing can't be polled, since a write that comes late only makes it pass, so the test asserts the exact list after a later write, as `governance.spec.ts`'s rejection test does.
- To make the interface refetch mid-test, answer `**/api/events/stream**` with one frame, `data: <BoardEvent JSON>` and a blank line: `staleKeys` invalidates what that event type touches, the body ends, the client reconnects a second later, and `onResume` invalidates every query. The event's `id` must be a ULID.
- The fake holds the turn stream open and empty; answer `**/api/turns/stream**` with `turn_started` and `text` frames to give a citizen a live turn.

### Scrolling, focus, and touch

- Setting `scrollTop` in `evaluate` fires `scroll` only on the next frame, so a retrying assertion right after it can pass before the interface has seen the scroll. In the same `evaluate`, wait for the `scroll` event and two animation frames.
- A `click` listener on `window` runs after React's handler and the layout effects it flushes, so a list's position read there is where the click left it, before any frame: that tells a smooth scroll from an instant one without timing. Chromium's programmatic smooth scroll takes longer the further it goes, a second or more for a few thousand pixels on a loaded machine, and `page.emulateMedia({ reducedMotion: "reduce" })` switches `prefers-reduced-motion` mid-test.
- A key that moves the focus through a list a read fills waits first for the item it moves to. The CLI menu lists a citizen's own CLI alone until the page has read `/api/runners`, which can come after Playwright reports the request finished, so an ArrowDown pressed before then wraps back to it, and the focus stays there as the list grows. Playwright's tracing, `retain-on-failure` in the config and so in CI, slows each step enough to hide such a race: with `trace: "off"`, `citizens.spec.ts`'s keyboard switch failed 10 runs in 20 without the wait and passed 20 in 20 with it.
- Touch scrolling needs a context with `hasTouch: true` and CDP `Input.dispatchTouchEvent` (`touchStart`, several `touchMove`s, `touchEnd`); `Input.synthesizeScrollGesture` with `gestureSourceType: "touch"` scrolls nothing.
- oxlint's `react(immutability)` refuses `el.tabIndex = -1` on an element taken from a hook's ref through an array spread; `el.setAttribute("tabindex", "-1")` passes.

### Scrollbars and other browsers

- Headless Chromium reads every scrollbar as 0 px (see [Chromium and scrollbars](interface.md#chromium-drops-the-webkit-scrollbar-styles-on-any-element-that-sets-scrollbar-width-or-scrollbar-color)). With `--hide-scrollbars` dropped, Chromium's `scrollbar-width: thin` takes 10 px and the app's `::-webkit-scrollbar` style 6 px.
- Playwright's Firefox (1.63) loads a stylesheet that sets `scrollbar-width: none` on every box whenever it runs headless, so headless Firefox can check scroll positions and events but never a drawn scrollbar. It also rounds and scrolls differently: a wheel moves a list far less than Chromium's in the same time, and `scrollHeight` and an end `scrollTop` can round down where Chromium's round up.
- Chromium can resolve the other browsers' rules: `scrollbar-width: initial` on a box makes it follow the `::-webkit-scrollbar` rules alone, as WebKit does, and adding `@layer base { * { scrollbar-width: thin } }` with `page.addStyleTag` gives the cascade Firefox resolves, since `styles.css` sets that only where `::-webkit-scrollbar` is unsupported.

### Layout

- The content's resize handle is `getByRole("button", { name: /^Width of the board's content/ })`, and its accessible name gives the width. Around the sky it is on the content island's left edge, where `ArrowRight` narrows the content by 32 px and `ArrowLeft` widens it; beside the sky it is on the panel's right edge, where `ArrowRight` widens it and `ArrowLeft` narrows it. An init script setting `localStorage` `stellaris.contentWidth` to a number sets the content to that width from the first frame, and one setting `stellaris.boardLayout` to `beside` puts the board beside the sky (`besideTheSky` in `e2e/layout.spec.ts`). Beside the sky in a window under 708 px the navigator is its rail, `getByRole("region", { name: "Board", exact: true })`, and the `Board navigator` region exists only while the rail's channels are open (`fitsBeside` in the same spec checks the fit there).
- Measure an item relative to its scroller (`rect.y - scroller.y + scrollTop`), not by `offsetTop`, which changes with any new positioned wrapper.
- A layout a view settles after it measures, as the runners list's `data-cut` (`useCutStates` in `board/RunnersView.tsx`), settles when its `ResizeObserver` reports a resize, which comes in the next frame, before it paints, and so after the resize handle's accessible name already gives the new width. Read it after two animation frames in the same `evaluate`, as `e2e/runners-fit.spec.ts` does: read at once, a 524 px island with the view's scrollbar at a 20 px root showed the list cut nothing and scrolled 5 px sideways, a state no frame painted.
- The Citizens list's rows are subgrids as wide as every column together, so their own `scrollWidth` never shows overflow; read sideways overflow on the list's scroller. A grid item's box spans its whole column, so check where text is drawn with a `Range` over the cell's text nodes.
- Playwright's `deviceScaleFactor`, a device descriptor's included, scales the picture but still lays text out in CSS pixels, while Chromium at a real scale lays it out in device pixels and rounds a font differently: a count's digits sat a device pixel high at a real 2 and level at an emulated one. For a real scale, launch Chromium with `--force-device-scale-factor=<n>` and open the context with a null viewport, so `devicePixelRatio` reads `n`, from a project with no device descriptor: a descriptor's `deviceScaleFactor` refuses a null viewport, and so does a context a test makes itself in a project that has one, since Playwright fills every option the test leaves out from the project.

### What the first page loads

The first page loads the chunks `index.html` names (`grep -o 'assets/[^"]*\.js' <out>/index.html`) and what they import. `board/compose.ts` loads with it, because the ask box uses it, so anything it imports is eager. Rolldown puts its runtime helpers in one chunk that `index` imports from wherever they landed, which is how re-exporting micromark from `shared`'s root once moved them into the parser's chunk (see [mentions](board.md#a-mention-is-an-name-outside-code)). Hashes cascade, since chunks import helpers from `index`, so compare a build with the base's by chunk name with the hash stripped.

`git archive origin/dev apps/web` into a scratch folder with a `node_modules` link to `apps/web/node_modules`, then `NODE_ENV=production vite build` there, builds the base's interface against the branch's `packages/shared` build in seconds, which holds while the branch only adds to `shared`; `vite preview --outDir <dir>` serves either build on a spare port.

## Probes

### A real server and runner by hand

The tests run the runner protocol in one process and the e2e specs answer `/api` from a fake, so a change to the hello, the runner record, or `/api/runners` is checked end to end only by hand. After `pnpm build`, in a scratch folder `$D`:

- `node apps/cli/dist/index.js --data $D/data --json init --name probe` prints `{dataDir, userToken}`, and `… --json runner add <name>` prints `{runner, token}`. Run both before the server starts, since the CLI writes the data directory directly.
- `STELLARIS_DATA_DIR=$D/data STELLARIS_PORT=<spare> STELLARIS_WEB_DIR=<repo>/apps/web/dist node apps/server/dist/index.js` starts the server, which serves the built interface too; a Playwright probe can run against it with the token set in `localStorage` (`stellaris.token`) by an init script. While it runs, add runners with `POST /api/runners`.
- `HOME=<a folder of its own> GIT_CONFIG_NOSYSTEM=1 STELLARIS_SERVER_URL=http://127.0.0.1:<spare> STELLARIS_RUNNER_TOKEN=<token> STELLARIS_RUNNER_DIR=$D/runner STELLARIS_CLIS=claude node apps/runner/dist/index.js` registers a runner in about a second; without the token it enrolls and logs the code. A `HOME` per runner gives each its own global gitconfig and no CLI login: there Claude Code's usage read answers `rate_limits_available: false`, recorded as `status: none`, and Codex's `account/rateLimits/read` refuses, a 500 from the quota route.
- Stop the runners and the server by PID, and wait for each to exit before deleting `$D`.

To check an older build against a newer one, `git archive` the base into a folder, install, and `tsc -b` there, then run the base's runner against the branch's server and the reverse. Zod objects strip unknown keys, so an older server's schema accepts a newer outcome and drops its new fields, which a node script parsing the new object with the base's `packages/shared/dist` shows.

### Scripts against the board

After `pnpm build`, a `.mts` script run with the root `node_modules/.bin/tsx` can import `packages/board-core/dist/index.js` (a `.ts` one is compiled as CommonJS and refuses top-level await). `Board.init(dir, { name })` makes a society; `Board.open(dir, { now: () => new Date(clock) })` opens it on a clock the script moves, so `addWorkRoles` from `apps/server/dist/testing/scripted-backend.js`, `addAgent`, and `beginTurn` and `finishTurn` per turn record turns at chosen times (`usage: null` records one without a count). An event log written by hand is JSONL lines of `{id, ts, type, actor, payload}` with 26-character Crockford ids in order, appended to `new BoardPaths(dir).eventLog()` before `Board.open`, which makes an oracle for anything summed over the log: compare `tokenUse` with `listTurns` summed over the same window, for one.

To time the mention parse on the write path, post a large body with `postMessage(USER, { channel, body })` (`USER = { name: "user", role: "user" }`) right before a one-line post, with a 10 ms `setInterval` measuring the longest stall of the event loop; end each body with a name in a code span and a plain name, so the stored `mentions` say whether the post was parsed or fell back to counting every name.

To run several of one citizen's conversations at once, a test of your own beside `apps/server/src/integration.test.ts` can use `startTestSociety` with a backend whose `runTurn` reads its conversation from `board.resolveToken(request.mcp.token)` (`scope`, `thread`, `channel`) and its worktree from `request.spec.cwd`; `society.run({ agent, project, channel, thread, trigger, priority })` runs one turn start to finish, so `Promise.all` of several keeps them in flight together, and turns that wait on a shared promise inside `runTurn` overlap for sure.

### A CLI against a stub model service

To see what a real CLI does with an answer from the model service, such as an overload or a server error, drive the built adapter against a stub on 127.0.0.1, with no login and nothing billed. Run a small HTTP server that answers what the case needs, and a node script that imports `CodexBackend` or `ClaudeAgentBackend` from the build with `recordDir` set and calls `runTurn`. Run the script under `env -i` with `HOME` and the CLI's config folder in a scratch folder, and with `HTTPS_PROXY`, `HTTP_PROXY` and `ALL_PROXY` at `127.0.0.1:9` and `NO_PROXY=127.0.0.1`, so nothing else leaves the machine. A test, which runs in the machine's own environment, sets the four lowercase names too, as `token.test.ts` in `adapter-claude` does: Claude Code 2.1.312 reads `https_proxy` and `no_proxy` before `HTTPS_PROXY` and `NO_PROXY`, so with the uppercase names alone in the test, the machine's `https_proxy` took the CLI's two connections to `api.anthropic.com`, and its `no_proxy=*` sent them straight out.

- **Claude Code:** the backend's `env` takes `ANTHROPIC_BASE_URL` (the stub), `ANTHROPIC_API_KEY` (any value) and `CLAUDE_CONFIG_DIR`. The stub answers `POST /v1/messages` with the status and an `{"type":"error","error":{…}}` body.
- **A working Claude turn** is a `text/event-stream` answer: `message_start` with the request's `usage`, each content block's start, delta, and stop, `message_delta` with the `stop_reason` and `output_tokens`, then `message_stop`. With the adapter's status schema the CLI offers a `StructuredOutput` tool, and a call of it with the status ends the run. A request's messages can hold a `system` entry after the prompt, so read the trailing messages after the last `assistant` one. A tool call of `Agent` (`description`, `prompt`, `subagent_type`, and `model` for a model of its own) starts a sub-agent, which Claude Code 2.1.283 runs in the background, and whose end starts a run of its own; the sub-agent's requests carry its prompt, and the CLI's title request offers no tools, so give each its own usage and check a turn's count against what the stub answered. A compaction's request, as `/compact` sends, offers the turn's tools too, but its last user message says "Do NOT call any tools" and asks for an `<analysis>` block and a `<summary>` block in text: answered with a tool call, the compaction fails as "summarization produced empty response" and the session keeps its record (Claude Code 2.1.312 and 2.1.332).
- **Codex:** a `config.toml` in the scratch `CODEX_HOME` sets `model_provider` to a `[model_providers.<name>]` entry with `base_url` at the stub's `/v1`, `wire_api = "responses"`, and an `env_key`. The stub answers `POST /v1/responses` with a server-sent event stream (`response.created`, `response.output_item.done` with an `output_text` message, and `response.completed` with `usage`) or with an error status and body. Rate-limit headers (`x-codex-primary-used-percent`, `-window-minutes`, `-reset-at`) make Codex report them. The backend's `codexPath` runs another Codex version, unpacked from `npm pack @openai/codex@<version>-linux-x64` with no install scripts.
- **Codex's own refusals:** a stub answering `POST /v1/responses` with `response.created` and then `response.failed`, whose `error.code` is `context_length_exceeded`, makes codex-cli 0.165.0 fail the turn as "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying." A sign-in it cannot refresh takes a ChatGPT login in the scratch `CODEX_HOME/auth.json`: an unsigned JWT with a past `exp` and the `https://api.openai.com/auth` claims `chatgpt_plan_type` and `chatgpt_account_id`, as both `id_token` and `access_token`, a `refresh_token`, an `account_id`, and an old `last_refresh`. Add a provider with `requires_openai_auth = true` at the stub, and `CODEX_REFRESH_TOKEN_URL_OVERRIDE` at a stub route answering 401 with `error.code` `refresh_token_invalidated`. Codex refreshes first (`refresh_reason` `proactive_expiry`), and the turn fails as "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again." The adapter marks neither `transient`.
- **Codex's remote compaction** runs only for a provider Codex takes for OpenAI's or Azure's, so name the stub's provider `azure` and set `model_auto_compact_token_limit` low. The compaction is a request to `/v1/responses` whose last input item is `{"type":"compaction_trigger"}`, and its answer is one output item `{"type":"compaction","encrypted_content":…}`.
- **A Codex sub-agent** comes from the stub answering with a `function_call` named `spawn_agent` that carries a `namespace`, without which Codex answers `unsupported call`. With `multi_agent`, on by default, the namespace is `multi_agent_v1` and the arguments `message` and `fork_context: false`; with `multi_agent_v2 = true` under `[features]`, it is `collaboration` and the arguments `task_name`, `message`, and `fork_turns: "none"`. The other sub-agent tools take the same namespace, which the request's `tools` list, as `multi_agent_v1`'s `send_input`, `wait_agent`, `close_agent`, and `resume_agent`, and v2's `followup_task`, `send_message`, `wait_agent`, `interrupt_agent`, and `list_agents`; a call naming the sub-agent takes its `agent_id` from the spawn's output in v1, and its task name in v2. The sub-agent's requests come to the same stub, told apart by their tools, which offer no `spawn_agent` at the default depth, since codex-cli 0.165.0 hands a v2 sub-agent its task encrypted, and holding one back keeps the sub-agent running into the parent's later requests, or its next turn on a session from `startResident`. A sub-agent of a sub-agent needs `max_depth = 2` under `[agents]` with `multi_agent`, whose default of 1 hides the spawn tool from a sub-agent; `multi_agent_v2` offers it to a sub-agent only on a model whose metadata names v2, which a stub's model has none of. Give each role its own usage, and the turn's count is checked against what the stub answered. `app-server-subagents-v1-recorded.jsonl`, `-v2-`, and `-v1-refused-` were recorded so, the model's calls scripted in turn, each once the previous one's output came back; a wait times out, at 10 seconds at the least, on a sub-agent whose request the stub holds longer.
- **A Codex tool's item** comes from the stub answering with a `function_call` named as the tool, such as `view_image` with a `path`, or with `namespace: "mcp__board"` for a board verb, which goes to the endpoint the turn's `mcp.url` names; a small MCP server answering that one verb stands in for the board. What the app server sends is then its own, and `app-server-image-recorded.jsonl` was recorded so. Before committing a recording, replace the scratch folders with the fixtures' (`/tmp/codex-probe`, `/home/codex/.codex`), and the host's name and the installation id in `remoteControl/status/changed`.
- **A `legacy` Codex thread**, the history mode a release before 0.151.0 or a store without its SQLite state database creates, comes from a `spawn` wrapper. It sets `capabilities.experimentalApi` on `initialize` and `historyMode: "legacy"` on `thread/start`.

### Parsers and recorded streams

- To parse the repository's TypeScript in a probe, import `parseAst` from rolldown's `dist/parse-ast-index.mjs` and call it with `{ lang: "ts" }` or `"tsx"`; it gives an ESTree tree with `start` and `end` offsets. TypeScript 7's root export holds only `version` and `versionMajorMinor`, and its API is under `typescript/unstable/sync`.
- Two oracles check what markdown is code: cmark-gfm, GitHub's C parser, from pip as `cmarkgfm` (`github_flavored_markdown_to_html(text, options=Options.CMARK_OPT_FOOTNOTES)`, which omits raw HTML and puts a fence's info string on `<pre lang>`), and `gh api markdown -f mode=gfm -f text='…'`, which renders as github.com does and stores nothing. micromark differs from cmark-gfm in a few places, such as an autolink literal taking a backtick into its URL and `<!-- … --->` closing a comment, so check a mismatch against micromark's own output.
- The adapters' recorded fixtures replay through `replay()` in each adapter's `quota.test.ts`: a `queryFn` yielding the fixture's SDK messages for Claude, and a fake `spawn` answering each request with its recorded response for Codex. Grok Build's replay through a stand-in SDK (`src/testing/fake-sdk.ts`), which the real session process loads in the real one's place, and tests write their own turns in the recordings' form. A probe can edit one field of one recorded event and run the turn. `codex app-server generate-ts --out <folder> --experimental` writes the installed Codex's protocol types with no login, with `HOME` set to a scratch folder.
- A request whose input fails the runner's message schema is skipped by the runner (`onMalformed` logs it), and the hub waits out the request's timeout, 60 s for a file read (`FILE_TIMEOUT_MS` in `turn-host`), before it answers 503. So feed a verb that forwards input to a runner every input the runner's schema refuses.
