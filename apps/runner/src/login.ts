import { GrokBackend, installSdk, signInDir } from "@stellaris/adapter-grok";
import { accountHome, RunnerLayout } from "@stellaris/runner-core";
import { loadRunnerConfig } from "@stellaris/shared";

/** The variables whose key the SDK takes before the one a sign-in keeps. */
const KEYS = [
  "GROK_BUILD_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_API_KEY_FILE",
  "CURSOR_SERVICE_ACCOUNT_KEY",
];

/**
 * `stellaris-runner login grok`: signs the runner in to Grok Build through a link the user opens in
 * any browser, says until when, and returns the exit code. It prints the key in no case.
 */
export async function login(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<number> {
  if (args.length !== 1 || args[0] !== "grok") {
    console.error("usage: stellaris-runner login grok");
    return 1;
  }
  const { grok } = new RunnerLayout(loadRunnerConfig(env).dataDir);
  try {
    await installSdk(grok.sdkDir, {
      installing: () => console.log(`Installing Grok Build's SDK in ${grok.sdkDir}.`),
    });
    const expires = await new GrokBackend(grok).signIn((url) => {
      console.log(`Open this link in any browser and approve the sign-in:\n\n  ${url}\n`);
    });
    const kept = signInDir(accountHome(env));
    console.log(`Signed in until ${expires.toISOString()}. The key is kept in ${kept}.`);
  } catch (error) {
    console.error(`Not signed in: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const first = KEYS.find((name) => env[name]);
  if (first !== undefined) {
    console.warn(`Warning: ${first} is set, and its key is used before this sign-in.`);
  }
  return 0;
}
