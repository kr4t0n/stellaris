import { randomUUID } from "node:crypto";
import { lstat, readlink, rename, symlink } from "node:fs/promises";
import os from "node:os";

/** The home of the account the runner runs as, as a CLI started with this environment finds it. */
export function accountHome(env: Readonly<Record<string, string | undefined>>): string {
  return env["HOME"] || os.homedir();
}

/**
 * Makes `link` a link to `target`, which needn't be there, and says whether it is one. A file or a
 * folder in the link's place is left as it is. Sessions start side by side, so a link takes its
 * place whole.
 */
export async function linkTo(link: string, target: string): Promise<boolean> {
  const there = await lstat(link).catch(() => null);
  if (there !== null && !there.isSymbolicLink()) {
    return false;
  }
  if (there === null || (await readlink(link)) !== target) {
    const staged = `${link}.${randomUUID()}`;
    await symlink(target, staged);
    await rename(staged, link);
  }
  return true;
}
