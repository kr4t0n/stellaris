#!/usr/bin/env node
import { installSdk } from "@stellaris/adapter-grok";
import {
  CliSetupCheck,
  GitIdentityCheck,
  RunnerHttpError,
  RunnerLayout,
  createRunner,
  enrollRunner,
  readCredentials,
  replaceCredentials,
  saveCredentials,
  savedCredentials,
  type RunnerDaemon,
} from "@stellaris/runner-core";
import { STELLARIS_VERSION, loadRunnerConfig } from "@stellaris/shared";
import pino from "pino";
import { buildBackends } from "./backends.js";
import { moveGrok } from "./grok-folder.js";
import { login } from "./login.js";
import { repoint } from "./repoint.js";

const VERSION = STELLARIS_VERSION;

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}
if (args.includes("--help")) {
  console.log(
    [
      "stellaris-runner: runs a Stellaris society's turns on this machine with the CLIs that",
      "STELLARIS_CLIS names: claude (Claude Code), codex, antigravity (agy), and grok (Grok Build),",
      "the first three when it is unset, so claude,codex leaves Antigravity out. Start it with",
      "STELLARIS_SERVER_URL set to the board server: the first start prints a code to approve on",
      "the board, and the runner keeps what approval returns in STELLARIS_RUNNER_DIR",
      "(./runner-data) with its other files. STELLARIS_RUNNER_TOKEN takes a token registered on the",
      "board instead. Every setting is a STELLARIS_* variable:",
      "https://github.com/kr4t0n/stellaris#environment-variables",
      "",
      "stellaris-runner repoint <new address>: once the board server has moved, points what approval",
      "returned at its new address, so the runner connects there as itself instead of asking to be",
      "approved again. Run it as the runner's account with the runner's STELLARIS_RUNNER_DIR, then",
      "restart the runner with STELLARIS_SERVER_URL set to the same address.",
      "",
      "stellaris-runner login grok: signs the runner in to Grok Build through a link to open in any",
      "browser. Run it as the runner's account, whose ~/.cursor/sdk keeps the sign-in, with the",
      "runner's STELLARIS_RUNNER_DIR, or give the runner an API key in GROK_BUILD_API_KEY instead.",
    ].join("\n"),
  );
  process.exit(0);
}
if (args[0] === "repoint") {
  process.exit(await repoint(args.slice(1), process.env));
}
if (args[0] === "login") {
  process.exit(await login(args.slice(1), process.env));
}
if (args.length > 0) {
  // Not quoted back, since what was typed may be a token.
  console.error(
    "stellaris-runner takes only repoint <new address>, login grok, --version, or --help; with none of them it starts the runner",
  );
  process.exit(1);
}

const config = loadRunnerConfig(process.env);
const log = pino({ level: config.logLevel });
const layout = new RunnerLayout(config.dataDir);

const backends = (() => {
  try {
    return buildBackends(config.clis, {
      env: process.env,
      layout,
      stderr: (cli, line) => log.debug({ [cli]: line.trimEnd() }, "cli stderr"),
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
})();

// The runner's start waits for it, so no turn finds it missing; once there, it asks nobody anything.
if (config.clis.includes("grok")) {
  await moveGrok(layout, (line) => log.warn(line)).catch((error: unknown) =>
    fail(
      `could not move Grok Build's folder: ${error instanceof Error ? error.message : String(error)}. Clear the way for the new one, or leave grok out of STELLARIS_CLIS.`,
    ),
  );
  const installing = (): void => log.info(layout.grok, "installing Grok Build's SDK");
  await installSdk(layout.grok.sdkDir, { installing }).catch((error: unknown) =>
    fail(
      `could not install Grok Build's SDK: ${error instanceof Error ? error.message : String(error)}. Start this runner where npm reaches its registry, or leave grok out of STELLARIS_CLIS.`,
    ),
  );
}

// Checked at startup, before any enrollment, so a gap shows beside the code to approve, each warning
// again only when its gap changed: the account's git identity, again before every hello, and each
// offered CLI's program and sign-in, whose answer the first hello sends, checked again for a hello
// only once a connection has dropped, and, while a CLI was signed out, every few minutes and before
// its quota is read.
const identity = new GitIdentityCheck(log);
const cliSetup = new CliSetupCheck(log, backends);
await Promise.all([identity.check(), cliSetup.check()]);

function fail(message: string): never {
  log.error(message);
  process.exit(1);
}

function refused(error: unknown): boolean {
  return error instanceof RunnerHttpError && error.status === 401;
}

/**
 * Asks the board to enroll this runner, waits for the user's approval there, and keeps the token.
 * `moved` says what to do instead when the runner has credentials for another address.
 */
async function enroll(moved: string | null = null): Promise<string> {
  const { name, token } = await enrollRunner({
    serverUrl: config.serverUrl,
    version: VERSION,
    clis: config.clis,
    capabilities: config.capabilities,
    log,
    onCode: (enrollment, approveUrl) => {
      log.info(
        { code: enrollment.userCode, url: approveUrl, expiresAt: enrollment.expiresAt },
        "waiting for the user to approve this runner on the board",
      );
      if (process.stderr.isTTY) {
        process.stderr.write(
          [
            "",
            ...(moved === null
              ? ["This runner is not enrolled yet. Approve it on the board:"]
              : [moved, "", "If this is another board, approve this runner there:"]),
            `  ${approveUrl}`,
            `or open runners on the board and approve the code ${enrollment.userCode}.`,
            "",
            "",
          ].join("\n"),
        );
      }
    },
  }).catch((error: unknown) => fail(`could not enroll this runner: ${String(error)}`));
  await saveCredentials(layout, { serverUrl: config.serverUrl, name, token });
  log.info({ runner: name, credentials: layout.credentials }, "runner enrolled");
  return token;
}

async function connect(token: string): Promise<RunnerDaemon> {
  const daemon = createRunner({
    serverUrl: config.serverUrl,
    token,
    dataDir: config.dataDir,
    backends,
    version: VERSION,
    slots: config.slots,
    capabilities: config.capabilities,
    log,
    gitIdentity: identity,
    cliSetup,
  });
  await daemon.start();
  return daemon;
}

let runner: RunnerDaemon;
if (config.token !== null) {
  runner = await connect(config.token).catch((error: unknown) =>
    fail(
      refused(error)
        ? "the server refused STELLARIS_RUNNER_TOKEN; register the runner again or leave the variable unset to enroll"
        : String(error),
    ),
  );
} else {
  const saved = await readCredentials(layout, config.serverUrl);
  const elsewhere = saved === null ? await savedCredentials(layout) : null;
  const moved =
    elsewhere === null
      ? null
      : `This runner is enrolled as ${elsewhere.name} at ${elsewhere.serverUrl}, not at ${config.serverUrl}. If the server moved, do not approve a new code: stop this runner, run \`stellaris-runner repoint ${config.serverUrl}\`, and start it again.`;
  if (moved !== null) {
    log.warn(moved);
  }
  let enrolledAgain = false;
  try {
    runner = await connect(saved?.token ?? (await enroll(moved)));
  } catch (error) {
    // Saved credentials the server no longer knows, as after the runner was removed or the
    // society created again, are replaced by a new enrollment.
    if (saved === null || !refused(error)) {
      fail(String(error));
    }
    log.warn(
      { runner: saved.name },
      "the server refused this runner's saved token; enrolling again",
    );
    await replaceCredentials(layout, saved, null);
    enrolledAgain = true;
    runner = await connect(await enroll()).catch((retry: unknown) => fail(String(retry)));
  }
  // The token decides who the runner is; the saved name only labels its log, so it follows a
  // rename on the board while the saved token is the one the server took.
  if (saved !== null && !enrolledAgain && saved.name !== runner.name) {
    await replaceCredentials(layout, saved, { ...saved, name: runner.name }).catch(
      (error: unknown) => {
        log.warn({ error: String(error) }, "could not save the runner's new name");
      },
    );
  }
}
log.info(
  {
    runner: runner.name,
    server: config.serverUrl,
    dataDir: config.dataDir,
    clis: config.clis,
    slots: config.slots ?? "unlimited",
    capabilities: config.capabilities,
  },
  "runner started",
);

// The user removed this runner on the board, and it has stopped: it exits with 0, as a signal's
// stop does, so a supervisor that restarts only a failure leaves it stopped. Its saved credentials
// stay, so started again it asks to enroll, as it would with them gone.
void runner.removed.then(() => {
  log.info({ runner: runner.name }, "runner removed from the board; exiting");
  process.exit(0);
});

const shutdown = async (signal: string): Promise<void> => {
  log.info({ signal }, "runner shutting down; waiting for running turns");
  await runner.stop();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
