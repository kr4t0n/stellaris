import { RunnerLayout, repointCredentials } from "@stellaris/runner-core";
import { loadRunnerConfig } from "@stellaris/shared";

/**
 * `stellaris-runner repoint <new address>`: points the credentials an enrollment saved at the
 * address the board server moved to, says what it did, and returns the exit code. It prints the
 * token in no case.
 */
export async function repoint(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<number> {
  const [serverUrl] = args;
  if (serverUrl === undefined || args.length > 1) {
    console.error("usage: stellaris-runner repoint <new address>");
    return 1;
  }
  const config = loadRunnerConfig(env);
  if (config.token !== null) {
    console.log(
      "This runner takes its token from STELLARIS_RUNNER_TOKEN, so there is nothing to repoint: restart it with the new STELLARIS_SERVER_URL.",
    );
    return 0;
  }
  try {
    const { name, from, to, changed, unchecked } = await repointCredentials({
      layout: new RunnerLayout(config.dataDir),
      serverUrl,
    });
    if (!changed) {
      console.log(`${name} already points at ${to}; nothing changed.`);
      return 0;
    }
    console.log(`${name} now points at ${to} (was ${from}).`);
    if (unchecked === null) {
      console.log("The board there knows this runner.");
    } else {
      console.warn(
        `Warning: the board there could not be asked whether it knows this runner (${unchecked}). Check the address before you restart the runner.`,
      );
    }
    console.log(`Restart it with STELLARIS_SERVER_URL=${to}.`);
    return 0;
  } catch (error) {
    console.error(`Nothing changed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
