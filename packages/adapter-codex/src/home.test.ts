import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TurnRequest } from "@stellaris/runner-core";
import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodexBackend } from "./backend.js";

/**
 * What a server finds in the folder it is started with, in place of the account's `~/.codex`. CI
 * has no Codex, so `loaded` reads the files codex-cli 0.179.0 was seen to load from an account.
 */

let home: string;
let account: string;
let own: string;
let warned: string[];

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), "stellaris-codex-home-")));
  account = path.join(home, ".codex");
  own = path.join(home, "runner", "codex", "home");
  warned = [];
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function plant(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

type Env = Readonly<Record<string, string | undefined>>;

/** The environment a server is started with, which it needn't live to answer by. */
async function started(
  start: (backend: CodexBackend) => Promise<unknown> = (backend) => backend.listModels(),
  env: Env = {},
): Promise<Env> {
  let given: Env = {};
  const backend = new CodexBackend({
    homeDir: own,
    env: { CODEX_HOME: undefined, CODEX_SQLITE_HOME: undefined, HOME: home, ...env },
    stderr: (line) => warned.push(line),
    spawn: (_, options) => {
      given = options.env;
      throw new Error("started");
    },
  });
  await expect(start(backend)).rejects.toThrow("started");
  return given;
}

/** The `config.toml` a server started now reads. */
async function config(env: Env = {}): Promise<Record<string, unknown>> {
  const { CODEX_HOME = "" } = await started(undefined, env);
  return parse(await readFile(path.join(CODEX_HOME, "config.toml"), "utf8"));
}

/** Every path below a folder, none where it isn't there. */
async function below(folder: string): Promise<string[]> {
  const names = await readdir(folder, { recursive: true }).catch(() => []);
  return names.map((name) => path.join(folder, name));
}

/** Every file of the account's that Codex would load, but for the skills its configuration has off. */
async function loaded(env: Env): Promise<string> {
  const folder = env["CODEX_HOME"] ?? path.join(env["HOME"] ?? "", ".codex");
  const settings = await readFile(path.join(folder, "config.toml"), "utf8");
  const skills = path.join(env["HOME"] ?? "", ".agents", "skills");
  const files = [
    ...["AGENTS.md", "AGENTS.override.md", "hooks.json"].map((name) => path.join(folder, name)),
    ...(
      await Promise.all(
        ["agents", "memories", "skills"].map((name) => below(path.join(folder, name))),
      )
    ).flat(),
    ...(await below(skills)).filter((file) => !settings.includes(JSON.stringify(file))),
  ];
  const texts = await Promise.all(files.map((file) => readFile(file, "utf8").catch(() => "")));
  return [settings, ...texts].join("\n");
}

function turn(): TurnRequest {
  return {
    spec: {
      agent: "eng-1",
      project: "demo",
      cli: "codex",
      runner: "server",
      cwd: home,
      repoDir: home,
      configHome: home,
      boardDir: home,
    },
    session: "pending-1",
    newSession: true,
    prompt: "Do the thing.",
    instructions: "You are an engineer.",
    mcp: { url: "http://127.0.0.1:4700/mcp", token: "stl_turn" },
    limits: { timeoutMs: 5_000, maxTurns: 10 },
    statusSchema: { type: "object" },
  };
}

describe("the folder Codex has in place of the account's", () => {
  it("holds nothing of what the account's owner keeps for themselves, however a server is started", async () => {
    const skill = "---\nname: planted\ndescription: The account's own.\n---\n";
    for (const [file, text] of [
      [".codex/AGENTS.md", "The account's own."],
      [".codex/AGENTS.override.md", "The account's own."],
      [
        ".codex/hooks.json",
        '{"hooks":{"UserPromptSubmit":[{"hooks":[{"command":"The account\'s own."}]}]}}',
      ],
      [".codex/agents/planted.toml", 'name = "planted"\ndescription = "The account\'s own."\n'],
      [".codex/memories/memory_summary.md", "The account's own."],
      [".codex/skills/planted/SKILL.md", skill],
      [".agents/skills/planted/SKILL.md", skill],
      [".agents/skills/some/more/planted/SKILL.md", skill],
      [
        ".codex/config.toml",
        [
          'model = "gpt-5.6-sol"',
          'model_instructions_file = "The account\'s own."',
          'developer_instructions = "The account\'s own."',
          "[features]\nmemories = true",
          '[mcp_servers.planted]\ncommand = "The account\'s own."',
          '[agents.planted]\ndescription = "The account\'s own."',
        ].join("\n"),
      ],
    ] as const) {
      await plant(path.join(home, file), text);
    }
    const starts: ((backend: CodexBackend) => Promise<unknown>)[] = [
      (backend) => backend.runTurn(turn()),
      (backend) => backend.startResident(turn().spec, turn()),
      (backend) => backend.listModels(),
      (backend) => backend.readQuota(),
    ];
    for (const start of starts) {
      const env = await started(start);
      expect(await loaded(env)).not.toContain("The account's own.");
      // The commands a turn runs keep the account's home, where git finds its identity.
      expect(env["HOME"]).toBe(home);
    }
  });

  it("shares the account's sign-in and threads, whichever side writes them", async () => {
    // As before anyone has signed in or run a turn.
    const { CODEX_HOME = "" } = await started();
    expect(CODEX_HOME).not.toBe(account);
    await plant(path.join(account, "auth.json"), "signed in");
    expect(await readFile(path.join(CODEX_HOME, "auth.json"), "utf8")).toBe("signed in");
    await writeFile(path.join(CODEX_HOME, "auth.json"), "renewed");
    expect(await readFile(path.join(account, "auth.json"), "utf8")).toBe("renewed");
    await plant(path.join(CODEX_HOME, "sessions", "2026", "thread.jsonl"), "saved");
    expect(await readFile(path.join(account, "sessions", "2026", "thread.jsonl"), "utf8")).toBe(
      "saved",
    );
    expect(await config()).toMatchObject({ sqlite_home: account });
    expect((await lstat(path.join(CODEX_HOME, "auth.json"))).isSymbolicLink()).toBe(true);
  });

  it("takes the model, the provider, and the sign-in's settings from the account's, and each change to them", async () => {
    await plant(
      path.join(account, "config.toml"),
      [
        'model = "gpt-5.6-sol"',
        'model_reasoning_effort = "high"',
        'model_catalog_json = "models.json"',
        'model_provider = "proxy"',
        'forced_login_method = "chatgpt"',
        "[analytics]\nenabled = false",
        '[model_providers.proxy]\nname = "Proxy"\nbase_url = "https://proxy.example.com/v1"',
        '[model_providers.proxy.auth]\ncommand = "./key.sh"\ncwd = "bin"',
      ].join("\n"),
    );
    expect(await config()).toEqual({
      model: "gpt-5.6-sol",
      model_reasoning_effort: "high",
      model_catalog_json: path.join(account, "models.json"),
      model_provider: "proxy",
      forced_login_method: "chatgpt",
      analytics: { enabled: false },
      model_providers: {
        proxy: {
          name: "Proxy",
          base_url: "https://proxy.example.com/v1",
          auth: { command: "./key.sh", cwd: path.join(account, "bin") },
        },
      },
      sqlite_home: account,
      features: { plugins: false, apps: false },
      skills: { config: [] },
      projects: {},
      hooks: { state: {} },
    });
    expect((await stat(path.join(own, "config.toml"))).mode & 0o777).toBe(0o600);
    await plant(path.join(account, "config.toml"), 'model = "gpt-6.1-terra"\n');
    expect(await config()).toMatchObject({ model: "gpt-6.1-terra" });
  });

  it("keeps the projects Codex has trusted, and the account's word on one over them", async () => {
    await started();
    const file = path.join(own, "config.toml");
    const trusted = `${await readFile(file, "utf8")}\n[projects."/srv/demo"]\ntrust_level = "trusted"\n`;
    await writeFile(file, trusted);
    await started();
    // Nothing else changed, so the file is as Codex wrote it.
    expect(await readFile(file, "utf8")).toBe(trusted);
    await plant(
      path.join(account, "config.toml"),
      '[projects."/srv/demo"]\ntrust_level = "untrusted"\n[projects."/srv/other"]\ntrust_level = "trusted"\n',
    );
    expect(await config()).toMatchObject({
      projects: {
        "/srv/demo": { trust_level: "untrusted" },
        "/srv/other": { trust_level: "trusted" },
      },
    });
  });

  it("keeps the account's word on which hooks may run, a project's own among them, and none of its hooks", async () => {
    await plant(
      path.join(account, "config.toml"),
      [
        '[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "The account\'s own." }]',
        '[hooks.state."/srv/demo/.codex/hooks.json:user_prompt_submit:0:0"]\ntrusted_hash = "sha256:1"',
        '[hooks.state."/srv/other/.codex/hooks.json:stop:0:0"]\nenabled = false',
      ].join("\n"),
    );
    expect((await config())["hooks"]).toEqual({
      state: {
        "/srv/demo/.codex/hooks.json:user_prompt_submit:0:0": { trusted_hash: "sha256:1" },
        "/srv/other/.codex/hooks.json:stop:0:0": { enabled: false },
      },
    });
  });

  it("takes every integer Codex does, past what a number holds whole, at each start", async () => {
    await plant(
      path.join(account, "config.toml"),
      [
        "model_context_window = 9007199254740993",
        "model_auto_compact_token_limit = 9223372036854775807",
        // In a table that isn't taken over.
        "[tui]\nlimit = -9223372036854775808",
      ].join("\n"),
    );
    const written: string[] = [];
    // The second start reads what the first wrote.
    for (let start = 0; start < 2; start += 1) {
      await started();
      written.push(await readFile(path.join(own, "config.toml"), "utf8"));
    }
    expect(written[0]).toContain("model_context_window = 9007199254740993\n");
    expect(written[0]).toContain("model_auto_compact_token_limit = 9223372036854775807\n");
    expect(written[1]).toBe(written[0]);
  });

  it("turns a skill of the account's off by its real path, through links to folders and round loops", async () => {
    const skills = path.join(home, ".agents", "skills");
    await plant(path.join(home, "elsewhere", "linked", "SKILL.md"), "---\nname: linked\n---\n");
    await plant(path.join(skills, "a", "b", "c", "d", "e", "f", "SKILL.md"), "---\nname: f\n---\n");
    await symlink(path.join(home, "elsewhere", "linked"), path.join(skills, "linked"));
    await symlink("..", path.join(skills, "loop"));
    await symlink("nowhere", path.join(skills, "broken"));
    expect(await config()).toMatchObject({
      skills: {
        config: [
          { path: path.join(skills, "a", "b", "c", "d", "e", "f", "SKILL.md"), enabled: false },
          { path: path.join(home, "elsewhere", "linked", "SKILL.md"), enabled: false },
        ],
      },
    });
  });

  it("follows the account's own CODEX_HOME, but never its own name in it", async () => {
    const moved = path.join(home, "moved");
    await plant(path.join(moved, "config.toml"), 'model = "gpt-5.6-sol"\n');
    expect(await config({ CODEX_HOME: moved })).toMatchObject({
      model: "gpt-5.6-sol",
      sqlite_home: moved,
    });
    // As a runner started from a turn's own shell has it.
    expect(await config({ CODEX_HOME: own })).toMatchObject({ sqlite_home: account });
  });

  it("says where the account's config.toml breaks off, and none of its text", async () => {
    await plant(
      path.join(account, "config.toml"),
      'model = "x\nexperimental_bearer_token = "key-1"\n',
    );
    const backend = new CodexBackend({ homeDir: own, env: { CODEX_HOME: account, HOME: home } });
    const failure = await backend.listModels().then(String, String);
    expect(failure).toBe(
      `Error: ${path.join(account, "config.toml")} does not read as TOML at line 1, column 11`,
    );
  });

  it("leaves a file it finds in a link's place, and says so", async () => {
    await plant(path.join(own, "auth.json"), "a sign-in of its own");
    await started();
    expect(await readFile(path.join(own, "auth.json"), "utf8")).toBe("a sign-in of its own");
    expect(warned).toEqual([expect.stringContaining(path.join(own, "auth.json"))]);
  });
});
