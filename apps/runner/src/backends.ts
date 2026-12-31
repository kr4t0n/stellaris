import { AntigravityBackend } from "@stellaris/adapter-antigravity";
import { ClaudeAgentBackend } from "@stellaris/adapter-claude";
import { CodexBackend, CodexSandboxSchema } from "@stellaris/adapter-codex";
import { GrokBackend } from "@stellaris/adapter-grok";
import type { AgentBackend, RunnerLayout } from "@stellaris/runner-core";
import type { CliKind } from "@stellaris/shared";

/**
 * What every CLI's backend is built from: the runner's environment, its data directory, and where
 * a CLI's stderr goes.
 */
export interface BackendSettings {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly layout: RunnerLayout;
  readonly stderr: (cli: CliKind, line: string) => void;
}

/** A builder for every CLI kind, so one added to `CliKindSchema` fails the build until it has one. */
const BUILDERS: { readonly [K in CliKind]: (settings: BackendSettings) => AgentBackend } = {
  claude: ({ env, stderr }) =>
    new ClaudeAgentBackend({
      stderr: (line) => stderr("claude", line),
      recordDir: env["STELLARIS_RECORD_DIR"],
    }),
  codex: ({ env, layout, stderr }) =>
    new CodexBackend({
      homeDir: layout.codexHome,
      stderr: (line) => stderr("codex", line),
      recordDir: env["STELLARIS_RECORD_DIR"],
      // Full access by default: no sandbox, no approvals. A runner that wants Codex's own
      // sandbox back sets STELLARIS_CODEX_SANDBOX; on Linux that needs user namespaces.
      sandbox: CodexSandboxSchema.parse(env["STELLARIS_CODEX_SANDBOX"] ?? "danger-full-access"),
    }),
  // agy on the PATH with its state in ~/.gemini, as the runner's image has them. Its quota read,
  // print mode, takes no --gemini-dir and reads $HOME/.gemini, so the folder is agy's own.
  antigravity: ({ env, stderr }) =>
    new AntigravityBackend({
      stderr: (line) => stderr("antigravity", line),
      recordDir: env["STELLARIS_RECORD_DIR"],
    }),
  // The SDK is no part of the runner: `installSdk` puts it in the data directory as it starts.
  grok: ({ env, layout, stderr }) =>
    new GrokBackend({
      ...layout.grok,
      stderr: (line) => stderr("grok", line),
      recordDir: env["STELLARIS_RECORD_DIR"],
    }),
};

/** A backend for each CLI the runner is configured with, and for no other. */
export function buildBackends(
  clis: readonly CliKind[],
  settings: BackendSettings,
): Partial<Record<CliKind, AgentBackend>> {
  return Object.fromEntries(clis.map((cli) => [cli, BUILDERS[cli](settings)]));
}
