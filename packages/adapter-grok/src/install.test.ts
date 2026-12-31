import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSdk } from "./install.js";
import { SDK_VERSION, type LockedPackage } from "./sdk-lock.js";

/** npm itself, against a registry of tiny packages on this machine. */

// What runs right before each rename and removal, with the paths it is given, so a test can have
// another install come in between.
const seam = vi.hoisted(() => {
  const state: { before?: ((...paths: string[]) => Promise<void>) | undefined } = {};
  return state;
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await seam.before?.(String(args[0]), String(args[1]));
      return actual.rename(...args);
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      await seam.before?.(String(args[0]));
      return actual.rm(...args);
    },
  };
});

const NATIVE = `@cursor/sdk-${process.platform}-${process.arch}`;

let dir: string;
let sdkDir: string;
let registry: Server;
/** The tarballs the registry serves, by path. */
let tarballs: Map<string, Buffer>;
/** Every tarball asked for. */
let asked: string[];
let packages: Record<string, LockedPackage>;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-grok-install-"));
  sdkDir = path.join(dir, "grok", "sdk");
  tarballs = new Map();
  asked = [];
  registry = createServer((request, response) => {
    const url = request.url ?? "";
    asked.push(url);
    const body = tarballs.get(url);
    response.writeHead(body === undefined ? 404 : 200).end(body);
  });
  registry.listen(0, "127.0.0.1");
  await once(registry, "listening");
  const address = registry.address();
  env = {
    HOME: dir,
    npm_config_registry: `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}/`,
    npm_config_cache: path.join(dir, "cache"),
    npm_config_fetch_retries: "0",
  };
  packages = {
    "@cursor/sdk": await publish("@cursor/sdk", SDK_VERSION, {
      dependencies: { helper: "1.0.0" },
      optionalDependencies: { [NATIVE]: SDK_VERSION },
      peerDependencies: { zod: "^4.0.0" },
    }),
    [NATIVE]: { ...(await publish(NATIVE, SDK_VERSION)), optional: true },
    helper: await publish("helper", "1.0.0"),
    zod: await publish("zod", "4.0.0"),
  };
});

afterEach(async () => {
  seam.before = undefined;
  await close();
  await rm(dir, { recursive: true, force: true });
});

async function close(): Promise<void> {
  if (registry.listening) {
    registry.closeAllConnections();
    await new Promise((resolve) => registry.close(resolve));
  }
}

/** Puts a package on the registry, with a script npm would run at its install, and pins it. */
async function publish(
  name: string,
  version: string,
  asks: Partial<LockedPackage> = {},
  text = "",
): Promise<LockedPackage> {
  const packed = await mkdtemp(path.join(dir, "pack-"));
  await mkdir(path.join(packed, "package"));
  const scripts = { install: `touch ${path.join(dir, "script-ran")}` };
  await writeFile(
    path.join(packed, "package", "package.json"),
    JSON.stringify({ name, version, scripts, ...asks }),
  );
  await writeFile(path.join(packed, "package", "index.js"), text);
  await promisify(execFile)("tar", ["-czf", "it.tgz", "package"], { cwd: packed });
  const body = await readFile(path.join(packed, "it.tgz"));
  tarballs.set(`/${name}/-/${path.basename(name)}-${version}.tgz`, body);
  const integrity = `sha512-${createHash("sha512").update(body).digest("base64")}`;
  return { version, integrity, ...asks };
}

/** Installs, and answers whether there was anything to install. */
async function install(): Promise<boolean> {
  let installing = false;
  await installSdk(sdkDir, { env, packages, installing: () => (installing = true) });
  return installing;
}

/** Puts another version's SDK in the folder. */
async function older(): Promise<void> {
  const sdk = path.join(sdkDir, "node_modules", "@cursor", "sdk");
  await mkdir(sdk, { recursive: true });
  await writeFile(path.join(sdk, "package.json"), JSON.stringify({ version: "1.6.0" }));
}

/** What stands beside the SDK's folder and in it. */
async function installed(): Promise<string[]> {
  const beside = await readdir(path.dirname(sdkDir));
  const inside = await readdir(path.join(sdkDir, "node_modules")).catch(() => []);
  return [...beside, ...inside.filter((name) => !name.startsWith("."))];
}

function ago(minutes: number): Date {
  return new Date(Date.now() - minutes * 60_000);
}

describe("installing the SDK", () => {
  it("puts exactly the pinned packages in the folder and runs none of their scripts", async () => {
    expect(await install()).toBe(true);
    expect(await installed()).toEqual(["sdk", "@cursor", "helper", "zod"]);
    const scope = await readdir(path.join(sdkDir, "node_modules", "@cursor"));
    expect(scope.toSorted()).toEqual(["sdk", path.basename(NATIVE)].toSorted());
    expect(asked.toSorted()).toEqual([...tarballs.keys()].toSorted());
    await expect(stat(path.join(dir, "script-ran"))).rejects.toThrow("ENOENT");
  });

  it("asks nobody for anything once the pinned packages are there", async () => {
    await install();
    await close();
    expect(await install()).toBe(false);
  });

  it("puts the pinned packages in the place of another version's or another lockfile's", async () => {
    await older();
    const sdk = path.join(sdkDir, "node_modules", "@cursor", "sdk");
    await writeFile(path.join(sdk, "of-the-old-one.js"), "");
    expect(await install()).toBe(true);
    expect((await readdir(sdk)).toSorted()).toEqual(["index.js", "package.json"]);

    packages["helper"] = await publish("helper", "1.0.1");
    packages["@cursor/sdk"] = await publish("@cursor/sdk", SDK_VERSION, {
      dependencies: { helper: "1.0.1" },
    });
    expect(await install()).toBe(true);
    const helper = path.join(sdkDir, "node_modules", "helper", "package.json");
    expect(JSON.parse(await readFile(helper, "utf8"))).toMatchObject({ version: "1.0.1" });
  });

  it.each(["@cursor/sdk", NATIVE, "helper", "zod"])(
    "refuses %s published again with other contents, and leaves nothing of the install",
    async (name) => {
      const version = packages[name]?.version ?? "";
      const { dependencies, optionalDependencies, peerDependencies } = packages[name] ?? {};
      await publish(
        name,
        version,
        {
          ...(dependencies && { dependencies }),
          ...(optionalDependencies && { optionalDependencies }),
          ...(peerDependencies && { peerDependencies }),
        },
        "altered();",
      );
      await expect(install()).rejects.toThrow("EINTEGRITY");
      expect(await installed()).toEqual([]);
    },
  );

  it("refuses an SDK without its half for this machine, which npm alone would leave out", async () => {
    tarballs.delete(`/${NATIVE}/-/${path.basename(NATIVE)}-${SDK_VERSION}.tgz`);
    await expect(install()).rejects.toThrow("404");
    expect(await installed()).toEqual([]);
  });

  it("refuses a package that says it is another version than the one pinned", async () => {
    packages["@cursor/sdk"] = { ...(await publish("@cursor/sdk", "1.7.1")), version: "1.7.1" };
    await expect(install()).rejects.toThrow(`is 1.7.1, not ${SDK_VERSION}`);
    expect(await installed()).toEqual([]);
  });

  it.each(["global=true", "location=global"])(
    "installs into its folder for an account whose npm has %s",
    async (setting) => {
      await writeFile(path.join(dir, ".npmrc"), `${setting}\n`);
      await install();
      expect(await installed()).toEqual(["sdk", "@cursor", "helper", "zod"]);
    },
  );

  it("clears what an install cut short left long ago, and nothing of one that may be running", async () => {
    for (const [name, minutes] of [
      ["sdk-cut", 11],
      ["sdk-new", 5],
      ["sessions", 60],
    ] as const) {
      const folder = path.join(path.dirname(sdkDir), name);
      await mkdir(path.join(folder, "node_modules"), { recursive: true });
      await utimes(folder, ago(minutes), ago(minutes));
    }
    await install();
    expect((await readdir(path.dirname(sdkDir))).toSorted()).toEqual([
      "sdk",
      "sdk-new",
      "sessions",
    ]);
  });

  it("says what stopped it: no registry in reach, or no npm", async () => {
    await close();
    await expect(install()).rejects.toThrow("ECONNREFUSED");
    env["PATH"] = dir;
    await expect(install()).rejects.toThrow("there is no npm on the PATH");
  });

  it("lets a sign-in beside a runner's start install it too", async () => {
    expect(await Promise.all([install(), install()])).toEqual([true, true]);
    expect(await installed()).toEqual(["sdk", "@cursor", "helper", "zod"]);
    expect(await install()).toBe(false);
  });

  describe.each([
    ["no SDK", async () => {}],
    ["another version's", older],
  ])("beside another install, over %s", (_there, before) => {
    beforeEach(before);

    it("ends well when both are about to put theirs in the folder", async () => {
      const both = Promise.withResolvers<void>();
      let waiting = 0;
      seam.before = async (_from, to) => {
        if (to === sdkDir) {
          waiting += 1;
          if (waiting === 2) {
            both.resolve();
          }
          await both.promise;
        }
      };
      expect(await Promise.all([install(), install()])).toEqual([true, true]);
      expect(await installed()).toEqual(["sdk", "@cursor", "helper", "zod"]);
      expect(await install()).toBe(false);
    });

    it("leaves the one the other has put there, which may be loading", async () => {
      let ended = false;
      seam.before = async (...paths) => {
        if (paths.includes(sdkDir)) {
          seam.before = undefined;
          ended = await install();
          await writeFile(path.join(sdkDir, "of-the-other"), "");
        }
      };
      expect([await install(), ended]).toEqual([true, true]);
      expect(await readdir(sdkDir)).toContain("of-the-other");
      expect(await installed()).toEqual(["sdk", "@cursor", "helper", "zod"]);
    });
  });
});
