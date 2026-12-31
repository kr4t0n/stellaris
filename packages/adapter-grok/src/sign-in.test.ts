import type * as FsPromises from "node:fs/promises";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startStubBoard, type StubBoard } from "./testing/board.js";
import { society, type Society } from "./testing/harness.js";

/**
 * A sign-in made on 0.6.0, which kept it in the runner's own folder, as the first sessions after an
 * update start side by side. `real-sdk.test.ts` runs Cursor's SDK with what this leaves.
 */

/** Runs before a rename, which a test holds there, and whether the disk takes no file. */
const seam = vi.hoisted(
  (): { before?: ((from: string) => Promise<void>) | undefined; full: boolean } => ({
    full: false,
  }),
);

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await seam.before?.(String(args[0]));
      return actual.rename(...args);
    },
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      if (seam.full) {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return actual.copyFile(...args);
    },
  };
});

let board: StubBoard;
let place: Society;
/** The folder 0.6.0 kept the sign-in in, and the account's. */
let own: string;
let account: string;
let logged: string[];

beforeEach(async () => {
  board = await startStubBoard("turn-token");
  place = await society(board);
  own = path.join(place.dir, "home", ".cursor", "sdk");
  account = path.join(place.account, ".cursor", "sdk");
  logged = [];
  await mkdir(own, { recursive: true });
  await writeFile(path.join(own, "auth.json"), "the runner's", { mode: 0o600 });
});

afterEach(async () => {
  seam.before = undefined;
  seam.full = false;
  await place.close();
  await board.close();
});

/** Starts a process, and gives the sign-in it finds. */
async function start(): Promise<string> {
  const backend = await place.backend({ lines: [] }, { stderr: (line) => logged.push(line) });
  await backend.checkSetup();
  return signIn(own);
}

async function signIn(folder: string): Promise<string> {
  return readFile(path.join(folder, "auth.json"), "utf8").catch(() => "none");
}

it("moves it once however many processes start, each with the sign-in there", async () => {
  const second = Promise.withResolvers<void>();
  const first = Promise.withResolvers<string>();
  const shared: string[] = [];
  let moves = 0;
  seam.before = async (from) => {
    if (from !== own) {
      return;
    }
    // A start that finds the link from here on finds the sign-in behind it.
    shared.push(await signIn(account));
    moves += 1;
    if (moves === 1) {
      // Until another start has seen the folder too.
      await second.promise;
    } else {
      // That one goes on only once the link has taken the folder's place.
      second.resolve();
      await first.promise;
    }
  };
  const starts = [start(), start(), start()];
  void Promise.race(starts).then(first.resolve, first.reject);
  expect(await Promise.all(starts)).toEqual(Array(3).fill("the runner's"));
  expect(new Set(shared)).toEqual(new Set(["the runner's"]));
  expect(logged).toEqual([]);
  expect((await lstat(own)).isSymbolicLink()).toBe(true);
  expect(await readdir(path.dirname(own))).toEqual(["cli-config.json", "sdk"]);
  expect(await readdir(account)).toEqual(["auth.json"]);
});

it("goes on with it where it is while it can't be copied, and says so", async () => {
  seam.full = true;
  expect(await start()).toBe("the runner's");
  expect((await lstat(own)).isDirectory()).toBe(true);
  expect(logged).toEqual([expect.stringContaining(`stays in ${own}, since copying it to`)]);
  seam.full = false;
  expect(await start()).toBe("the runner's");
  expect(await signIn(account)).toBe("the runner's");
  expect((await lstat(own)).isSymbolicLink()).toBe(true);
});
