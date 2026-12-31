import { mkdir, readdir, rename, rmdir } from "node:fs/promises";
import path from "node:path";
import type { RunnerLayout } from "@stellaris/runner-core";

/**
 * Moves what Stellaris 0.6.0 kept for Grok Build, its SDK, home folder, and sessions, from `grok`
 * in the data directory to where they are looked for now. Only a runner's start does it, since a
 * sign-in may run beside a runner that still has the old folder open. What the new place already
 * has is in use there, so the old one stays, and the log names it.
 */
export async function moveGrok(layout: RunnerLayout, warn: (line: string) => void): Promise<void> {
  const before = path.join(layout.root, "grok");
  const now = path.dirname(layout.grok.homeDir);
  const kept = await readdir(before).catch(() => []);
  if (kept.length === 0) {
    return;
  }
  await mkdir(now, { recursive: true });
  for (const name of kept) {
    const [from, to] = [path.join(before, name), path.join(now, name)];
    await rename(from, to).catch((error: unknown) => {
      const code = error instanceof Error && "code" in error ? String(error.code) : String(error);
      // Another start has moved it.
      if (code !== "ENOENT") {
        warn(`${from} stays where it is and is not used, since it can't move to ${to} (${code})`);
      }
    });
  }
  // Only once it is empty.
  await rmdir(before).catch(() => undefined);
}
