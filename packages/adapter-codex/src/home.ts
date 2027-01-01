import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { accountHome, linkTo } from "@stellaris/runner-core";
import { parse, stringify, TomlError } from "smol-toml";

/**
 * The folder Codex has in place of the account's `~/.codex`, so that nothing the account's owner
 * keeps there for themselves reaches a turn: their `AGENTS.md`, skills, roles, hooks, MCP servers,
 * and memories. It links back to the account's sign-in and saved threads, and its `config.toml`
 * takes from the account's only the settings named here.
 */

type Table = Readonly<Record<string, unknown>>;

/** The account's sign-in, and the variables a provider's key may come from. */
const SIGN_IN = ["auth.json", ".env"];
/** The threads' files, which a conversation resumes from and the account's own Codex lists. */
const THREADS = ["sessions", "archived_sessions"];

/** What the account's `config.toml` settles for a turn. */
const KEPT = [
  // The model.
  "model",
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
  "model_context_window",
  "model_auto_compact_token_limit",
  "model_auto_compact_token_limit_scope",
  "model_post_turn_compact_threshold_percent",
  "model_catalog_json",
  "service_tier",
  // The provider.
  "model_provider",
  "model_providers",
  "oss_provider",
  "openai_base_url",
  "chatgpt_base_url",
  // The sign-in.
  "cli_auth_credentials_store",
  "forced_login_method",
  "forced_chatgpt_workspace_id",
  // Whether anything is sent to OpenAI about how Codex is used.
  "analytics",
  "feedback",
];

/** Codex looks no deeper for a skill below a skills folder. */
const SKILL_DEPTH = 6;

/** Codex takes integers of 64 bits, and a number holds fewer whole. */
const READ = { integersAsBigInt: "asNeeded" } as const;

function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Makes `homeDir` ready for a server started with this environment, and gives the environment to
 * start it with. Each start does it again, so a change to the account's settings or skills is
 * taken up by the next session.
 */
export async function ownHome(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  warn: (line: string) => void,
): Promise<{ readonly CODEX_HOME: string }> {
  const named = env["CODEX_HOME"];
  // A runner started from a turn's shell inherits this folder's own name.
  const account =
    named && path.resolve(named) !== path.resolve(homeDir)
      ? path.resolve(named)
      : path.join(accountHome(env), ".codex");
  await mkdir(homeDir, { recursive: true, mode: 0o700 });
  // Codex makes neither folder through a link to nothing.
  for (const name of THREADS) {
    await mkdir(path.join(account, name), { recursive: true, mode: 0o700 });
  }
  for (const name of [...SIGN_IN, ...THREADS]) {
    if (!(await linkTo(path.join(homeDir, name), path.join(account, name)))) {
      warn(`${path.join(homeDir, name)} is not the link to the account's that the runner made`);
    }
  }
  await writeConfig(homeDir, account, env);
  return { CODEX_HOME: homeDir };
}

async function writeConfig(
  homeDir: string,
  account: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const file = path.join(homeDir, "config.toml");
  const theirs = await readConfig(path.join(account, "config.toml"));
  const ours = await readConfig(file).catch((): Table => ({}));
  const skills = await skillFiles(path.join(accountHome(env), ".agents", "skills"));
  const wanted: Table = {
    ...keptOf(theirs, account),
    // The threads' database stays with their files.
    sqlite_home: beside(account, text(theirs["sqlite_home"]) ?? env["CODEX_SQLITE_HOME"] ?? ""),
    // What a ChatGPT account has installed or connected online.
    features: { plugins: false, apps: false },
    // Codex finds ~/.agents by HOME, which the commands a turn runs need as it is.
    skills: { config: skills.map((skill) => ({ path: skill, enabled: false })) },
    // Codex writes the projects it trusts, by folder, as it starts their first thread.
    projects: { ...tableOf(ours["projects"]), ...tableOf(theirs["projects"]) },
    // Which hooks may run, by the file that holds them, so that a trusted project's own do.
    hooks: { state: tableOf(tableOf(theirs["hooks"])["state"]) },
  };
  if (isDeepStrictEqual(ours, parse(stringify(wanted), READ))) {
    return;
  }
  const staged = `${file}.${randomUUID()}`;
  // A provider's settings may hold a key.
  await writeFile(staged, stringify(wanted), { mode: 0o600 });
  await rename(staged, file);
}

/** A `config.toml` as a table, empty where there is none. */
async function readConfig(file: string): Promise<Table> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
  let where = "";
  try {
    return parse(raw, READ);
  } catch (error) {
    // The parser's own words quote the lines around the mistake, which may hold a key.
    where = error instanceof TomlError ? ` at line ${error.line}, column ${error.column}` : "";
  }
  throw new Error(`${file} does not read as TOML${where}`);
}

/** The settings kept, with a path Codex would find beside the account's file made whole. */
function keptOf(theirs: Table, account: string): Table {
  const kept: Record<string, unknown> = {};
  for (const key of KEPT) {
    if (theirs[key] !== undefined) {
      kept[key] = theirs[key];
    }
  }
  const catalog = text(kept["model_catalog_json"]);
  if (catalog !== undefined) {
    kept["model_catalog_json"] = beside(account, catalog);
  }
  if (isTable(kept["model_providers"])) {
    kept["model_providers"] = Object.fromEntries(
      Object.entries(kept["model_providers"]).map(([id, provider]) => {
        const auth = isTable(provider) ? provider["auth"] : undefined;
        const cwd = isTable(auth) ? text(auth["cwd"]) : undefined;
        return isTable(provider) && isTable(auth) && cwd !== undefined
          ? [id, { ...provider, auth: { ...auth, cwd: beside(account, cwd) } }]
          : [id, provider];
      }),
    );
  }
  return kept;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function tableOf(value: unknown): Table {
  return isTable(value) ? value : {};
}

/** A path as Codex reads it in the account's `config.toml`: from that folder, or from `~`. */
function beside(account: string, file: string): string {
  return file === "~" || file.startsWith("~/") ? file : path.resolve(account, file);
}

/** The real path of every skill Codex would find below a folder, links to folders followed. */
async function skillFiles(root: string): Promise<string[]> {
  const found = new Set<string>();
  const seen = new Set<string>();
  let folders = [root];
  for (let depth = 0; depth <= SKILL_DEPTH; depth += 1) {
    const below: string[] = [];
    for (const folder of folders) {
      const real = await realpath(folder).catch(() => null);
      if (real === null || seen.has(real)) {
        continue;
      }
      seen.add(real);
      for (const name of await readdir(real).catch(() => [])) {
        const file = path.join(real, name);
        const kind = await stat(file).catch(() => null);
        if (kind?.isDirectory() === true && !name.startsWith(".")) {
          below.push(file);
        } else if (kind?.isFile() === true && name === "SKILL.md") {
          found.add(await realpath(file));
        }
      }
    }
    folders = below;
  }
  return [...found].toSorted();
}
