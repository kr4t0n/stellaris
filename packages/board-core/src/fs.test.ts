import { describe, expect, it } from "vitest";
import { parseLooseMarkdown } from "./fs.js";

describe("parseLooseMarkdown", () => {
  it("cuts short a key that repeats an alias, which could otherwise fill the heap", () => {
    // YAML reads a list used as a key as its items joined, so aliases make a long key of a short
    // file. Running out of memory ends the process, which the catch around the parse cannot stop.
    const aliases = Array.from({ length: 30 }, () => "*a").join(", ");
    const raw = `---\nname: &a eng-1\n? [${aliases}]\n: kept\n---\n\nThe body.\n`;

    const { data, body, error } = parseLooseMarkdown(raw);

    expect(error).toBeNull();
    expect(body).toBe("The body.\n");
    const [name, key = ""] = Object.keys(data);
    expect(name).toBe("name");
    expect(data[key]).toBe("kept");
    expect(key).toMatch(/^(?:eng-1,)+eng-1\.\.\.$/);
    expect(key.split(",").length).toBeLessThan(30);
  });
});
