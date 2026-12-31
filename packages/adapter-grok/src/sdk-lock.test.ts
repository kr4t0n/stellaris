import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { SDK_PACKAGES, type LockedPackage } from "./sdk-lock.js";

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

it("pins the version, hash, and platform of every package pnpm-lock.yaml has the tests run", async () => {
  const lock = await readFile(path.join(packageDir, "..", "..", "pnpm-lock.yaml"), "utf8");
  const pinned = Object.entries(SDK_PACKAGES).map(([name, each]) => [
    `${name}@${each.version}`,
    each.integrity,
    each.os?.join(),
    each.cpu?.join(),
  ]);
  const locked = pinned.map(([key]) => {
    const entry = lock.split(new RegExp(`^  '?${key}'?:\n`, "m"))[1]?.split("\n\n")[0] ?? "";
    const list = (field: string): string | undefined =>
      new RegExp(`^    ${field}: \\[(.*)\\]$`, "m").exec(entry)?.[1];
    return [key, /integrity: (.*)\}/.exec(entry)?.[1], list("os"), list("cpu")];
  });
  expect(pinned).toEqual(locked);
});

const read = async (from: string, name: string): Promise<Partial<LockedPackage>> =>
  JSON.parse(await readFile(path.join(from, name, "package.json"), "utf8"));
/** The version, and what it asks for, which the lockfile leaves out where there is nothing. */
const asks = (each: Partial<LockedPackage> = {}): unknown[] => [
  each.version,
  each.dependencies ?? {},
  each.optionalDependencies ?? {},
  each.peerDependencies ?? {},
];

it("pins everything the SDK and its packages ask for, as their own manifests say it", async () => {
  // pnpm puts a package's dependencies beside it.
  const beside = path.join(
    await realpath(path.join(packageDir, "node_modules/@cursor/sdk")),
    "../..",
  );
  const statsig = path.join(await realpath(path.join(beside, "@statsig/js-client")), "../..");
  for (const [name, from] of [
    ["@cursor/sdk", beside],
    [`@cursor/sdk-${process.platform}-${process.arch}`, beside],
    ["zod", beside],
    ["@statsig/js-client", statsig],
    ["@statsig/client-core", statsig],
  ] as const) {
    expect([name, ...asks(SDK_PACKAGES[name])]).toEqual([name, ...asks(await read(from, name))]);
  }
  const asked = Object.values(SDK_PACKAGES).flatMap((each) =>
    Object.entries({ ...each.dependencies, ...each.optionalDependencies }),
  );
  expect(asked).not.toEqual([]);
  for (const [name, version] of asked) {
    expect([name, SDK_PACKAGES[name]?.version]).toEqual([name, version]);
  }
});
