import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readCredentials,
  replaceCredentials,
  saveCredentials,
  savedCredentials,
  type RunnerCredentials,
} from "./enroll.js";
import { RunnerLayout } from "./layout.js";
import { repointCredentials } from "./repoint.js";

const held: RunnerCredentials = {
  serverUrl: "http://old.example:4700",
  name: "studio",
  token: "stl_test-runner-token",
};
let layout: RunnerLayout;

beforeEach(async () => {
  layout = new RunnerLayout(await mkdtemp(path.join(os.tmpdir(), "stellaris-credentials-")));
  await saveCredentials(layout, held);
});

afterEach(() => rm(layout.root, { recursive: true, force: true }));

describe("repointCredentials", () => {
  it("saves with a reason when the new address takes the request and never answers", async () => {
    const repointed = await repointCredentials({
      layout,
      serverUrl: "http://new.example",
      answerMs: 20,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    expect(repointed).toEqual({
      name: "studio",
      from: held.serverUrl,
      to: "http://new.example",
      changed: true,
      unchecked: "it did not answer in 0.02 s",
    });
    expect(await savedCredentials(layout)).toEqual({ ...held, serverUrl: "http://new.example" });
  });

  it("writes the file whole and readable by its user alone, over a leftover of a cut write", async () => {
    await writeFile(`${layout.credentials}.partial`, "cut", { mode: 0o644 });
    await repointCredentials({
      layout,
      serverUrl: "http://new.example",
      fetch: () => Promise.resolve(Response.json({ files: {} })),
    });
    expect(await readdir(layout.root)).toEqual(["credentials.json"]);
    expect((await stat(layout.credentials)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(layout.credentials, "utf8"))).toEqual({
      ...held,
      serverUrl: "http://new.example",
    });
    // The token still goes only to the address saved with it.
    expect(await readCredentials(layout, held.serverUrl)).toBeNull();
    expect(await readCredentials(layout, "http://new.example/")).toMatchObject({ name: "studio" });
  });
});

describe("replaceCredentials", () => {
  it("replaces or removes what it was given, whatever name it carries", async () => {
    await saveCredentials(layout, { ...held, name: "renamed" });
    expect(await replaceCredentials(layout, held, { ...held, name: "atelier" })).toBe(true);
    expect(await savedCredentials(layout)).toEqual({ ...held, name: "atelier" });
    expect(await replaceCredentials(layout, held, null)).toBe(true);
    expect(await savedCredentials(layout)).toBeNull();
  });

  it("leaves another address, another token, and no file as they are", async () => {
    for (const other of [
      { ...held, serverUrl: "http://new.example" },
      { ...held, token: "stl_another-token" },
    ]) {
      await saveCredentials(layout, other);
      expect(await replaceCredentials(layout, held, null)).toBe(false);
      expect(await replaceCredentials(layout, held, held)).toBe(false);
      expect(await savedCredentials(layout)).toEqual(other);
    }
    await rm(layout.credentials);
    expect(await replaceCredentials(layout, held, held)).toBe(false);
    expect(await savedCredentials(layout)).toBeNull();
  });
});
