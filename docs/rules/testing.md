# Tests: rules

The detail behind these, and the incidents that shaped them, are in [internals/testing.md](../internals/testing.md).

## Rules

- Browser tests are `apps/web/e2e/*.spec.ts`, run by Playwright against the built interface with every `/api` request answered by the fake board, except the `society` project's, `*society.spec.ts`: the exit test and `resend.society.spec.ts`, each starting a board server of its own per test.
- A browser test that checks the page while a request is on its way holds that request until the test lets it go, never for a fixed time ([holding an answer](../internals/testing.md#the-fake-board)).
- A browser test that asserts what the fake board recorded (`board.writes`) after a press polls it with `expect.poll`, unless it has first awaited a change on the page that only that request's answer brings; a pending state such as `aria-busy` comes with the press, so it orders nothing. A check that a press sent nothing asserts the exact list after a later write instead ([what the fake records](../internals/testing.md#the-fake-board)).
- A browser test that presses again before one of the page's own timers fires moves the page's clock between the presses with `page.clock`, never waits a fixed time ([the page's clock](../internals/testing.md#a-browser-test-that-races-one-of-the-pages-timers-runs-on-the-pages-clock)).
- A wait for a turn on a test society's runner to reach its CLI passes `TURN_START_WAIT` (`apps/server/src/testing/harness.ts`), since the runner's git work before it outlasts Vitest's 1 s default under load; no other wait takes it ([the wait](../internals/testing.md#a-wait-for-a-turn-to-start-takes-turn_start_wait)).
- A wait for a turn's job to reach its runner, or a stand-in attached to the hub, passes `JOB_ARRIVAL_WAIT` from the same file, since the server opens the turn on the board's files before it sends the job ([the wait](../internals/testing.md#a-wait-for-a-job-to-arrive-takes-job_arrival_wait)).
- A wait for a runner of a test board's server to connect again, whatever ended its stream, passes `RECONNECT_WAIT` from the same file, and a test that stops work once it reaches a point waits for what reports that point, never a fixed time ([reconnects](../internals/testing.md#a-wait-for-a-runner-to-connect-again-takes-reconnect_wait), [stopping](../internals/testing.md#a-test-that-stops-work-at-a-point-waits-for-that-point)).
- A test that stops a runner and then sends a hello of its own through `RunnerHub.register` registers that stand-in under a runner name of its own, since the server can still write the stopped runner's last hello after `stop` resolves ([the rule](../internals/testing.md#a-stopped-runners-last-hello-can-still-land-so-a-stand-in-takes-a-name-of-its-own)).

## Gotchas

- Every test and every hook gets 30 s (`vitest.config.ts`); one that times out under load is no regression until the base's, run beside it at the same load, passes. `pnpm test -- --testTimeout=…` drops the flag: write `pnpm test --testTimeout=60000`. The resident-session test in `runner.test.ts` fails under heavy load whatever the timeout. A timed-out test can leave its `stellaris-*` temp folder, so point `TMPDIR` at a folder of your own.
- Scheduler tests run the onboarding turns to completion first, record turns only with `setup({ record: true })`, and compare the runner's wall-clock `endedAt` with the scheduler's injected clock in the reflection rule.
- Stop the hub (`RunnerHub.close`) before deleting a society's data directory: a runner's connection is written after the runner counts its stream open, and its disconnect after the stream closes, and `close` waits for both.
