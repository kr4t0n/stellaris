import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MOVE_PACK_LIMIT_BYTES, moveTransferMs, type ProjectRepo } from "@stellaris/shared";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TurnExecutor, type MoveRemote } from "./executor.js";
import { ExecaGit, type GitAuth } from "./git.js";
import { RunnerLayout } from "./layout.js";

const MOVE = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

async function rev(repo: string, ref: string): Promise<string> {
  return (await execa("git", ["rev-parse", ref], { cwd: repo })).stdout;
}

/** The runner's git, noting the clock each move's push and clone is given. */
class TimedGit extends ExecaGit {
  readonly clocks: Array<{ op: "push" | "clone"; timeoutMs: number | undefined }> = [];

  override async pushEverything(
    repoDir: string,
    url: string,
    auth: GitAuth | null,
    timeoutMs?: number,
  ): Promise<void> {
    this.clocks.push({ op: "push", timeoutMs });
    await super.pushEverything(repoDir, url, auth, timeoutMs);
  }

  override async cloneEverything(
    url: string,
    auth: GitAuth | null,
    dir: string,
    project: ProjectRepo,
    timeoutMs?: number,
  ): Promise<void> {
    this.clocks.push({ op: "clone", timeoutMs });
    await super.cloneEverything(url, auth, dir, project, timeoutMs);
  }
}

describe("a project's move on a runner", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-executor-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function runner(name: string) {
    const git = new TimedGit();
    const layout = new RunnerLayout(path.join(dir, name));
    const executor = new TurnExecutor({
      layout,
      backends: {},
      runnerName: () => name,
      git,
      serverUrl: "http://127.0.0.1:1",
    });
    return { git, layout, executor };
  }

  it("times the push by the packs it measured, and the clone by the size it is told or the cap", async () => {
    const project: ProjectRepo = {
      slug: "demo",
      origin: null,
      defaultBranch: "main",
      boardLands: false,
    };
    const a = runner("a");
    const repo = await a.git.ensureRepo(project, a.layout.repo("demo"));
    // Random bytes stay their size in a pack, so the clock moves past the ten minutes alone.
    await writeFile(path.join(repo, "weights.bin"), randomBytes(256 * 1024));
    await execa("git", ["add", "weights.bin"], { cwd: repo });
    await execa(
      "git",
      ["-c", "user.name=eng-1", "-c", "user.email=eng-1@x", "commit", "-qm", "weights"],
      { cwd: repo },
    );
    const carry = path.join(dir, "carry.git");
    await execa("git", ["init", "--quiet", "--bare", carry]);
    const remote: MoveRemote = { url: () => carry, authorization: null };

    const exported = await a.executor.exportProject({ move: MOVE, repo: project }, remote);
    expect(exported).toMatchObject({ ok: true });
    expect(exported.bytes).toBeGreaterThan(256 * 1024);
    expect(a.git.clocks).toEqual([{ op: "push", timeoutMs: moveTransferMs(exported.bytes) }]);

    const b = runner("b");
    await b.executor.importProject(
      { move: MOVE, repo: project, pullRequests: false, bytes: exported.bytes },
      remote,
    );
    expect(b.git.clocks).toEqual([{ op: "clone", timeoutMs: moveTransferMs(exported.bytes) }]);

    // From a server that names no size, the clone is timed for a pack at the cap.
    const c = runner("c");
    await c.executor.importProject({ move: MOVE, repo: project, pullRequests: false }, remote);
    expect(c.git.clocks).toEqual([
      { op: "clone", timeoutMs: moveTransferMs(MOVE_PACK_LIMIT_BYTES) },
    ]);
  });
});

describe("a landing after the remote rewrote the default branch", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-executor-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("brings nothing the remote dropped back from a branch nobody worked on, and logs where the default branch moved", async () => {
    const origin = path.join(dir, "origin.git");
    const seed = path.join(dir, "seed");
    const user = (...args: string[]) =>
      execa("git", ["-c", "user.name=u", "-c", "user.email=u@x", ...args], { cwd: seed });
    await execa("git", ["init", "-q", "-b", "main", seed]);
    await user("commit", "-q", "--allow-empty", "-m", "root");
    await user("commit", "-q", "--allow-empty", "-m", "secret");
    await execa("git", ["clone", "-q", "--bare", seed, origin]);

    const project: ProjectRepo = {
      slug: "demo",
      origin,
      defaultBranch: "main",
      boardLands: true,
    };
    const warned: Array<[object, string]> = [];
    const git = new ExecaGit();
    const layout = new RunnerLayout(path.join(dir, "a"));
    const executor = new TurnExecutor({
      layout,
      backends: {},
      runnerName: () => "a",
      git,
      log: {
        info: () => undefined,
        warn: (context, message) => warned.push([context, message]),
        error: () => undefined,
      },
      serverUrl: "http://127.0.0.1:1",
    });
    const repo = await git.ensureRepo(project, layout.repo("demo"));
    const branch = `task/${MOVE}`;
    await git.ensureBranch(repo, branch, "main");
    const from = await rev(repo, "main");
    await user("commit", "-q", "--amend", "--allow-empty", "-m", "no secret");
    await user("push", "-qf", origin, "main");
    const to = await rev(seed, "main");

    expect(await executor.land({ repo: project, branch })).toEqual({
      ok: true,
      detail: "nothing to land, since nobody worked on the task's branch",
    });
    expect(await rev(repo, "main")).toBe(to);
    expect(await rev(repo, branch)).toBe(to);
    expect(warned).toEqual([
      [{ project: "demo", branch: "main", from, to }, expect.stringContaining("rewritten")],
    ]);

    // One with work of its own stays at its tip when its landing is asked for again, since what a
    // landed branch changed is read from there.
    const worked = "task/01BX5ZZKBKACTAV9WEVGEMMVRZ";
    await git.ensureBranch(repo, worked, "main");
    const worktree = path.join(dir, "worked");
    await git.ensureTaskWorktree(repo, worktree, worked, "main");
    await writeFile(path.join(worktree, "work.txt"), "work\n", "utf8");
    await git.handBack(worktree, null, { name: "eng-1", email: "eng-1@x" });
    const work = await rev(repo, worked);
    for (let times = 0; times < 2; times += 1) {
      expect(await executor.land({ repo: project, branch: worked })).toMatchObject({ ok: true });
      expect(await rev(repo, worked)).toBe(work);
    }
  });
});
