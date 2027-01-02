import { describe, expect, it } from "vitest";
import { offersSubagent } from "./models.js";
import { recordedModels, recordedSubagentNames } from "./testing/harness.js";

describe("the names the sub-agent tool has for the models", () => {
  it("are each read as the one model they name, on a turn of any listed model", async () => {
    const listed = (await recordedModels()).map(({ id }) => id);
    const names = await recordedSubagentNames();
    const included = new Set(["grok-4.7", "grok-4.6", "grok-4.5", "composer-2.5"]);
    expect(Object.values(names).flat()).toHaveLength(130);

    const misread = listed.flatMap((own) =>
      Object.entries(names).flatMap(([model, called]) =>
        called
          .filter(
            (name) => offersSubagent(name, own, listed) !== (model === own || included.has(model)),
          )
          .map((name) => `${name} on ${own}`),
      ),
    );
    expect(misread).toEqual([]);
  });
});
