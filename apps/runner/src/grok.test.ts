import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** The runner as it ships, from `pnpm build`. */
const PROGRAM = fileURLToPath(new URL("../dist/index.js", import.meta.url));
/** The SDK the adapter's tests run, which the stand-in for npm hands the runner. */
const SDK = fileURLToPath(
  new URL("../../../packages/adapter-grok/node_modules/@cursor/sdk", import.meta.url),
);

let root: string;
let dataDir: string;
/** The board and Cursor's service at once: it refuses a runner, and takes a sign-in. */
let server: Server;
let url: string;
let asked: string[];

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "stellaris-grok-runner-"));
  dataDir = path.join(root, "runner");
  await mkdir(path.join(root, "home"));
  await mkdir(path.join(root, "bin"));
  asked = [];
  server = createServer((request, response) => {
    asked.push(request.url ?? "");
    if (request.url === "/auth/poll") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ accessToken: "a", refreshToken: "b" }));
    } else if (request.url === "/aiserver.v1.DashboardService/CreateServiceToken") {
      const key = Buffer.from("minted-key");
      response.setHeader("content-type", "application/proto");
      response.end(Buffer.concat([Buffer.from([0x0a, key.length]), key]));
    } else {
      response.writeHead(401).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  url = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
  await npm(`mkdir -p node_modules/@cursor && ln -s '${SDK}' node_modules/@cursor/sdk`);
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

/** Puts a stand-in for npm on the runner's PATH, which does this in the folder it installs in. */
async function npm(does: string): Promise<void> {
  const script = `#!/bin/sh\necho "$1" >> '${path.join(root, "npm-ran")}'\n${does}\n`;
  await writeFile(path.join(root, "bin", "npm"), script, { mode: 0o755 });
}

const npmRuns = async (): Promise<string[]> =>
  (await readFile(path.join(root, "npm-ran"), "utf8").catch(() => "")).split("\n").filter(Boolean);

/** Runs the built program to its end, with nothing of this machine's environment. */
async function run(
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<{ code: number; output: string }> {
  const options = {
    cwd: root,
    timeout: 25_000,
    env: {
      PATH: `${path.join(root, "bin")}:/usr/bin:/bin`,
      HOME: path.join(root, "home"),
      STELLARIS_CLIS: "grok",
      STELLARIS_RUNNER_DIR: dataDir,
      // The board refuses it once the runner has checked itself, so a runner that starts ends.
      STELLARIS_RUNNER_TOKEN: "stl_refused",
      STELLARIS_SERVER_URL: url,
      CURSOR_BACKEND_URL: url,
      CURSOR_API_BASE_URL: url,
      ...env,
    },
  };
  try {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [PROGRAM, ...args],
      options,
    );
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    if (!(error instanceof Error && "stdout" in error && "stderr" in error && "code" in error)) {
      throw error;
    }
    return { code: Number(error.code), output: [error.stdout, error.stderr].join("") };
  }
}

const REFUSED = "the server refused STELLARIS_RUNNER_TOKEN";

describe("a runner that lists grok", () => {
  it("installs the SDK as it first starts, and finds the runner signed out through it", async () => {
    const first = await run([]);
    expect(first.output).toContain("installing Grok Build's SDK");
    // Said by the SDK itself, in the process a session has.
    expect(first.output).toMatch(/"gap":"signed_out".*API key is required/);
    expect(first.output).toContain("stellaris-runner login grok");
    expect(first.output).toContain(REFUSED);

    const again = await run([]);
    expect(again.output).not.toContain("installing");
    expect(again.output).toContain(REFUSED);
    expect(await npmRuns()).toEqual(["ci"]);
  });

  it("goes on with what 0.6.0 kept in a folder of another name, two starts at once too", async () => {
    await run([]);
    // As 0.6.0 left them, its sign-in in the home folder itself.
    const [before, now] = [path.join(dataDir, "grok"), path.join(dataDir, "clis", "grok")];
    await rename(now, before);
    await rm(path.join(root, "home", ".cursor"), { recursive: true });
    await rm(path.join(before, "home", ".cursor", "sdk"));
    for (const file of ["home/.cursor/sdk/auth.json", "sessions/one/rules"]) {
      await mkdir(path.dirname(path.join(before, file)), { recursive: true });
      await writeFile(path.join(before, file), "Kept.");
    }

    for (const { output } of await Promise.all([run([]), run([])])) {
      expect(output).toContain(REFUSED);
      expect(output).not.toContain("installing");
      expect(output).not.toContain("stays where it is");
    }
    expect(await npmRuns()).toEqual(["ci"]);
    expect(await readFile(path.join(now, "sessions/one/rules"), "utf8")).toBe("Kept.");
    const signIn = path.join(root, "home", ".cursor", "sdk", "auth.json");
    expect(await readFile(signIn, "utf8")).toBe("Kept.");
    await expect(stat(before)).rejects.toThrow("ENOENT");
  });

  it("leaves of 0.6.0's folder what the new one has too, and says which", async () => {
    await run([]);
    for (const file of ["home/settings", "sessions/one/rules"]) {
      await mkdir(path.dirname(path.join(dataDir, "grok", file)), { recursive: true });
      await writeFile(path.join(dataDir, "grok", file), "Kept.");
    }
    const { output } = await run([]);
    expect(output).toContain(`${path.join(dataDir, "grok", "home")} stays where it is`);
    expect(output).toContain(REFUSED);
    expect(await readdir(path.join(dataDir, "grok"))).toEqual(["home"]);
    const moved = path.join(dataDir, "clis", "grok", "sessions/one/rules");
    expect(await readFile(moved, "utf8")).toBe("Kept.");
  });

  it("stops with a line in its log when 0.6.0's folder has nowhere to go", async () => {
    await mkdir(path.join(dataDir, "grok", "sdk"), { recursive: true });
    await writeFile(path.join(dataDir, "clis"), "");
    const { code, output } = await run([]);
    expect(code).toBe(1);
    const now = path.join(dataDir, "clis", "grok");
    expect(output.trimEnd().split("\n")).toEqual([expect.stringContaining(`mkdir '${now}'`)]);
    expect(output).toContain("could not move Grok Build's folder: ENOTDIR: ");
    expect(await readdir(path.join(dataDir, "grok"))).toEqual(["sdk"]);
    expect(asked).toEqual([]);
  });

  it("stops before it asks the board for anything when the SDK can't be installed", async () => {
    await npm(`echo 'npm error code EINTEGRITY' >&2; exit 1`);
    const { code, output } = await run([]);
    expect(code).toBe(1);
    expect(output).toContain("could not install Grok Build's SDK: code EINTEGRITY. Start this");
    expect(asked).toEqual([]);
  });

  it("installs nothing when it lists only other CLIs", async () => {
    const { output } = await run([], { STELLARIS_CLIS: "codex" });
    expect(output).toContain(REFUSED);
    expect(await npmRuns()).toEqual([]);
  });
});

describe("stellaris-runner login grok", () => {
  it("prints a link, waits for the user to approve it, and says until when, never the key", async () => {
    const { code, output } = await run(["login", "grok"]);
    expect(code).toBe(0);
    expect(output).toMatch(/approve the sign-in:\n\n {2}https:\/\/\S+\/loginDeepControl\?\S+\n\n/);
    expect(output).toMatch(/Signed in until \d{4}-\d\d-\d\dT[\d:.]+Z\. /);
    // The account's, which every use of the SDK there shares.
    const home = path.join(root, "home", ".cursor", "sdk");
    expect(output).toContain(`The key is kept in ${home}.\n`);
    expect(output).not.toContain("minted-key");
    const kept = await readFile(path.join(home, "auth.json"), "utf8");
    expect(JSON.parse(kept)).toMatchObject({ apiKey: "minted-key" });
  });

  it("says when a key in the environment is used before the sign-in", async () => {
    const { code, output } = await run(["login", "grok"], { GROK_BUILD_API_KEY: "a-key" });
    expect(code).toBe(0);
    expect(output).toContain("Warning: GROK_BUILD_API_KEY is set, and its key is used before");
    expect(output).not.toContain("a-key");
  });

  it("says why it could not sign in", async () => {
    const closed = { CURSOR_BACKEND_URL: "http://127.0.0.1:1" };
    const { code, output } = await run(["login", "grok"], closed);
    expect(code).toBe(1);
    expect(output).toContain("Not signed in: ");
  });

  it.each([[[]], [["codex"]], [["grok", "now"]]])("takes grok alone, not %j", async (args) => {
    const { code, output } = await run(["login", ...args]);
    expect(code).toBe(1);
    expect(output).toBe("usage: stellaris-runner login grok\n");
  });
});
