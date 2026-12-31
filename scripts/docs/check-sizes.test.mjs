import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const script = fileURLToPath(new URL("check-sizes.mjs", import.meta.url));

const folders = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Runs the check in a git repository holding these files, none of them committed. */
function check(files) {
  const root = mkdtempSync(path.join(tmpdir(), "check-sizes-"));
  folders.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  const { status, stderr } = spawnSync("node", [script], { cwd: root, encoding: "utf8" });
  return { status, problems: stderr.split("\n").filter((line) => line !== "") };
}

it("passes files at their limits, and reads no other markdown", () => {
  expect(
    check({
      "AGENTS.md": "a".repeat(20_000),
      "docs/rules/board.md": "a".repeat(24_000),
      "docs/internals/board.md": "a".repeat(90_000),
    }),
  ).toEqual({ status: 0, problems: [] });
});

it("fails each file past its limit, counted in bytes", () => {
  expect(
    check({
      // 10,001 letters of two bytes each.
      "AGENTS.md": "é".repeat(10_001),
      "docs/rules/board.md": "a".repeat(24_001),
      "docs/rules/ios.md": "a",
      "docs/rules/runners/quota.md": "a".repeat(24_001),
    }),
  ).toEqual({
    status: 1,
    problems: [
      "AGENTS.md: 20002 bytes, past its 20000: shorten it or move something, not the limit",
      "docs/rules/board.md: 24001 bytes, past its 24000: shorten it or move something, not the limit",
      "docs/rules/runners/quota.md: 24001 bytes, past its 24000: shorten it or move something, not the limit",
    ],
  });
});

it("fails when the files it reads are gone", () => {
  expect(check({ "docs/pages/board.md": "a" })).toEqual({
    status: 1,
    problems: ["AGENTS.md: not found", "docs/rules: no page found"],
  });
});
