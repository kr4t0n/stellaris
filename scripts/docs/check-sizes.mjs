// Fails when AGENTS.md or a page of docs/rules is past its limit. Every coding session loads
// AGENTS.md, and some CLIs keep only the start of a long one ("The toolchain" in
// docs/internals/delivery.md); a change to an area reads the area's whole page.
// Usage: node scripts/docs/check-sizes.mjs, from anywhere in the repository; `pnpm lint` runs it.
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

const AGENTS_LIMIT = 20_000;
const PAGE_LIMIT = 24_000;

const started = performance.now();
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const listed = execFileSync(
  "git",
  [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "AGENTS.md",
    "docs/rules/*.md",
  ],
  { cwd: root, encoding: "utf8" },
);
// A file deleted but not yet staged is still listed.
const sizes = [...new Set(listed.split("\0"))].flatMap((file) => {
  const found = file !== "" && statSync(path.join(root, file), { throwIfNoEntry: false });
  return found ? [{ file, bytes: found.size }] : [];
});

const problems = sizes.flatMap(({ file, bytes }) => {
  const limit = file === "AGENTS.md" ? AGENTS_LIMIT : PAGE_LIMIT;
  return bytes > limit
    ? [`${file}: ${bytes} bytes, past its ${limit}: shorten it or move something, not the limit`]
    : [];
});
// Moved elsewhere, they would pass unread.
if (!sizes.some(({ file }) => file === "AGENTS.md")) problems.push("AGENTS.md: not found");
if (!sizes.some(({ file }) => file !== "AGENTS.md")) problems.push("docs/rules: no page found");

for (const problem of problems) console.error(problem);
const took = Math.round(performance.now() - started);
console.log(
  `${problems.length === 0 ? "Every size within its limit" : `${problems.length} size ${problems.length === 1 ? "problem" : "problems"}`} among AGENTS.md and the pages of docs/rules (${sizes.length} files, ${took} ms).`,
);
process.exitCode = problems.length === 0 ? 0 : 1;
