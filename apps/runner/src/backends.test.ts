import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RunnerLayout } from "@stellaris/runner-core";
import { CliKindSchema, loadRunnerConfig, type CliKind } from "@stellaris/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBackends } from "./backends.js";

const settings = { env: {}, layout: new RunnerLayout("runner-data"), stderr: () => undefined };

describe("the runner's backends", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-backends-"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it("builds a backend for every CLI it is configured with, and for no other", () => {
    const kinds = CliKindSchema.options;
    for (const cli of kinds) {
      const backends = buildBackends([cli], settings);
      expect(Object.keys(backends)).toEqual([cli]);
      expect(backends[cli]?.kind).toBe(cli);
    }
    const all = buildBackends(kinds, settings);
    expect(Object.values(all).map((backend) => backend.kind)).toEqual(kinds);
  });

  it("runs Grok Build only where STELLARIS_CLIS names it, alone or beside others", () => {
    for (const named of ["grok", "claude,grok"]) {
      const { clis } = loadRunnerConfig({ STELLARIS_CLIS: named });
      expect(Object.keys(buildBackends(clis, settings))).toEqual(named.split(","));
    }
    expect(buildBackends(loadRunnerConfig({}).clis, settings)).not.toHaveProperty("grok");
  });

  it("runs Claude Code, Codex, and Antigravity where STELLARIS_CLIS is unset, and only those it names otherwise", () => {
    const unset = buildBackends(loadRunnerConfig({}).clis, settings);
    expect(Object.keys(unset)).toEqual(["claude", "codex", "antigravity"]);
    expect(Object.values(unset).map((backend) => backend.kind)).toEqual([
      "claude",
      "codex",
      "antigravity",
    ]);
    // Naming the other two is how a runner opts out of Antigravity.
    const optedOut = loadRunnerConfig({ STELLARIS_CLIS: "claude,codex" });
    expect(Object.keys(buildBackends(optedOut.clis, settings))).toEqual(["claude", "codex"]);
    const named = loadRunnerConfig({ STELLARIS_CLIS: "antigravity" });
    expect(Object.keys(buildBackends(named.clis, settings))).toEqual(["antigravity"]);
    expect(() => loadRunnerConfig({ STELLARIS_CLIS: "gemini" })).toThrow('"invalid_value"');
  });

  /**
   * What a stand-in for the CLI on the PATH, a shell script, prints as the runner starts it. It
   * exits at once, so the question it is started for fails.
   */
  async function started(cli: CliKind, program: string, script: string): Promise<string> {
    const given = path.join(dir, "given");
    await writeFile(path.join(dir, program), `#!/bin/sh\n{ ${script}; } > '${given}'\n`, {
      mode: 0o755,
    });
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env["PATH"] ?? ""}`);
    vi.stubEnv("HOME", path.join(dir, "account"));
    vi.stubEnv("CODEX_HOME", undefined);
    const layout = new RunnerLayout(path.join(dir, "runner"));
    const backends = buildBackends([cli], { ...settings, layout });
    await expect(backends[cli]?.listModels?.()).rejects.toThrow("exited");
    return (await readFile(given, "utf8")).trimEnd();
  }

  it.each([["codex", "codex", 'home="${CODEX_HOME:-$HOME/.codex}"', "codex/home"]] as const)(
    "starts %s on a folder with none of the account's own files",
    async (cli, program, home, own) => {
      for (const file of [
        ".codex/AGENTS.md",
        ".codex/skills/planted/SKILL.md",
        ".codex/agents/planted.toml",
        ".gemini/GEMINI.md",
        ".gemini/config/AGENTS.md",
        ".gemini/config/skills/planted/SKILL.md",
        ".gemini/skills/planted/SKILL.md",
      ]) {
        await mkdir(path.dirname(path.join(dir, "account", file)), { recursive: true });
        await writeFile(path.join(dir, "account", file), "The account's own.\n");
      }
      const printed = await started(
        cli,
        program,
        `${home}; echo "$home"; find -L "$home" -type f -exec cat {} +`,
      );
      expect(printed).not.toContain("The account's own.");
      expect(printed.split("\n")[0]).toBe(path.join(dir, "runner", own));
    },
  );

  it("starts the agy on the PATH, with telemetry off and its own state folder", async () => {
    const given = await started("antigravity", "agy", 'printf "%s\\n" "$@"');
    expect(given.split("\n")[0]).toBe("acp");
    expect(given.split("\n")).toContain("--disable-telemetry");
    // agy keeps its state in ~/.gemini, where its quota read, which takes no flag, looks too.
    expect(given.split("\n")).not.toContain("--gemini-dir");
  });
});
