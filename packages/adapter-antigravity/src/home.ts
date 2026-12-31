import { mkdir } from "node:fs/promises";
import path from "node:path";
import { accountHome, linkTo } from "@stellaris/runner-core";

/** agy's folder for its sign-in, its settings, and its conversations, below its gemini dir. */
const STATE = "antigravity-cli";

/**
 * Makes `geminiDir` ready as the folder agy has in place of the account's `~/.gemini`, so that
 * nothing the account's owner keeps there for themselves reaches a turn: their `GEMINI.md`,
 * skills, plugins, and MCP servers. It holds one link, to the account's state folder, and what the
 * owner put in that one does count. The whole folder is linked because agy renews its sign-in by
 * putting a new file in the old one's place, which would take a link to the file alone with it.
 */
export async function ownGeminiDir(
  geminiDir: string,
  env: Readonly<Record<string, string | undefined>>,
  warn: (line: string) => void,
): Promise<void> {
  const state = path.join(accountHome(env), ".gemini", STATE);
  // agy makes no folder through a link to nothing.
  await mkdir(state, { recursive: true, mode: 0o700 });
  await mkdir(geminiDir, { recursive: true, mode: 0o700 });
  if (!(await linkTo(path.join(geminiDir, STATE), state))) {
    warn(`${path.join(geminiDir, STATE)} is not the link to the account's that the runner made`);
  }
}
