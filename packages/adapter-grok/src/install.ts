import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { SDK_PACKAGES, type LockedPackage } from "./sdk-lock.js";
import { cliEnv, sdkGap } from "./sdk-process.js";

/** Above a slow download; npm by itself would wait longer for a registry that has gone silent. */
const INSTALL_LIMIT_MS = 5 * 60_000;

const REGISTRY = "https://registry.npmjs.org";

/**
 * What the folder asks npm for: the SDK, the zod it leaves to whoever installs it, and its native
 * half for this machine, which the SDK has as an optional package. npm goes on without an optional
 * one it can't install, one with another hash included; asked for here, it fails the install.
 */
const ASKED = ["@cursor/sdk", `@cursor/sdk-${process.platform}-${process.arch}`, "zod"];

export interface InstallOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Called once there is something to install, before npm starts. */
  readonly installing?: (() => void) | undefined;
  /** What to install, for tests. */
  readonly packages?: Readonly<Record<string, LockedPackage>> | undefined;
}

/**
 * Puts the pinned SDK in `sdkDir`, unless it is there already, which asks nobody anything. npm
 * installs exactly the packages of the lockfile written here, refuses a tarball whose hash is
 * another, and runs none of their scripts. They come together in a folder beside `sdkDir` that
 * takes its place once whole, so an install cut short leaves nothing a session could load.
 */
export async function installSdk(sdkDir: string, options: InstallOptions = {}): Promise<void> {
  const packages = options.packages ?? SDK_PACKAGES;
  const lock = lockfile(packages);
  await clearCutShort(sdkDir);
  if (await holds(sdkDir, lock)) {
    return;
  }
  options.installing?.();
  await mkdir(path.dirname(sdkDir), { recursive: true });
  const staged = await mkdtemp(`${sdkDir}-`);
  try {
    await writeFile(path.join(staged, "package.json"), json(manifest(packages)));
    await writeFile(path.join(staged, "package-lock.json"), lock);
    await npmInstall(staged, options.env);
    const gap = await sdkGap(staged);
    if (gap !== null) {
      throw new Error(gap);
    }
    // Another process, as a sign-in beside a runner's start, may have put the same one there.
    if (await holds(sdkDir, lock)) {
      return;
    }
    await rm(sdkDir, { recursive: true, force: true });
    await rename(staged, sdkDir);
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

/**
 * Removes the folder an install left beside `sdkDir` when its process was stopped. One that may be
 * another process's, still running, is younger than twice the time npm gets.
 */
async function clearCutShort(sdkDir: string): Promise<void> {
  const beside = path.dirname(sdkDir);
  const names = await readdir(beside).catch(() => []);
  for (const name of names.filter((each) => each.startsWith(`${path.basename(sdkDir)}-`))) {
    const staged = path.join(beside, name);
    const changed = await stat(staged).catch(() => null);
    if (changed !== null && Date.now() - changed.mtimeMs > 2 * INSTALL_LIMIT_MS) {
      await rm(staged, { recursive: true, force: true });
    }
  }
}

/** Whether `sdkDir` was installed from this lockfile, which names the kind of machine too. */
async function holds(sdkDir: string, lock: string): Promise<boolean> {
  const kept = await readFile(path.join(sdkDir, "package-lock.json"), "utf8").catch(() => null);
  return kept === lock && (await sdkGap(sdkDir)) === null;
}

async function npmInstall(
  folder: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
): Promise<void> {
  const args = [
    "ci",
    "--prefix",
    folder,
    // Against an account whose own settings install everything globally, which `ci` refuses.
    "--global=false",
    "--location=project",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-update-notifier",
    "--loglevel=error",
  ];
  try {
    await promisify(execFile)("npm", args, {
      cwd: folder,
      env: cliEnv(env),
      timeout: INSTALL_LIMIT_MS,
    });
  } catch (error) {
    throw new Error(npmWords(error), { cause: error });
  }
}

/** Why npm failed, in the lines it says so in. */
function npmWords(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  if ("code" in error && error.code === "ENOENT") {
    return "there is no npm on the PATH";
  }
  if ("killed" in error && error.killed === true) {
    return `npm did not finish within ${INSTALL_LIMIT_MS / 60_000} minutes`;
  }
  const said = "stderr" in error ? String(error.stderr) : "";
  const lines = said
    .split("\n")
    .map((line) => line.replace(/^npm error ?/, "").trim())
    .filter((line) => line !== "" && !line.startsWith("A complete log of this run"));
  return lines.length === 0 ? error.message : lines.join("; ");
}

function manifest(packages: Readonly<Record<string, LockedPackage>>): Record<string, unknown> {
  return {
    name: "grok-sdk",
    private: true,
    dependencies: Object.fromEntries(
      ASKED.flatMap((name) => {
        const locked = packages[name];
        return locked === undefined ? [] : [[name, locked.version]];
      }),
    ),
  };
}

/** npm's own lockfile, in the form its version 3 has. */
function lockfile(packages: Readonly<Record<string, LockedPackage>>): string {
  const { name, dependencies } = manifest(packages);
  return json({
    name,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name, dependencies },
      ...Object.fromEntries(
        Object.entries(packages).map(([each, { optional, ...locked }]) => [
          `node_modules/${each}`,
          {
            ...locked,
            resolved: tarball(each, locked.version),
            ...(optional === undefined || ASKED.includes(each) ? {} : { optional }),
          },
        ]),
      ),
    },
  });
}

function tarball(name: string, version: string): string {
  return `${REGISTRY}/${name}/-/${path.posix.basename(name)}-${version}.tgz`;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
