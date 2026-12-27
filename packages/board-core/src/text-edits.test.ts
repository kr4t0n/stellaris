import { describe, expect, it } from "vitest";
import { applyEdits } from "./text-edits.js";

/** Every string of the given length over two letters. */
function strings(length: number): string[] {
  return length === 0 ? [""] : strings(length - 1).flatMap((rest) => [`${rest}a`, `${rest}b`]);
}

/** Every place `part` begins in `text`, asked one by one. */
function places(text: string, part: string): number[] {
  return Array.from({ length: text.length }, (_, at) => at).filter((at) =>
    text.startsWith(part, at),
  );
}

/** What one edit of `old` to `-` gives, its refusal's words included. */
function outcome(text: string, old: string): string {
  try {
    return applyEdits(text, [{ old, new: "-" }], "it");
  } catch (error) {
    return /matched \d+ times/.exec(String(error))?.[0] ?? String(error);
  }
}

describe("applyEdits", () => {
  it("makes an edit where its old text is once, and counts every place, overlapping ones too", () => {
    const olds = [1, 2, 3, 4, 5].flatMap(strings);
    const cases = strings(8).flatMap((text) =>
      olds.map((old) => {
        const at = places(text, old);
        const [first = 0] = at;
        const made = `${text.slice(0, first)}-${text.slice(first + old.length)}`;
        return { text, old, gives: at.length === 1 ? made : `matched ${at.length} times` };
      }),
    );
    expect(new Set(cases.map(({ gives }) => gives.startsWith("matched")))).toEqual(
      new Set([true, false]),
    );
    expect(cases.map(({ text, old }) => ({ text, old, gives: outcome(text, old) }))).toEqual(cases);
  });

  it("counts in linear time, whatever the text and the edit repeat", () => {
    const text = "a".repeat(1_000_000);
    const half = "a".repeat(100_000);
    expect(() => applyEdits(text, [{ old: half, new: "" }], "it")).toThrow("matched 900001 times");
    expect(() => applyEdits(text, [{ old: `${half}b${half}`, new: "" }], "it")).toThrow(
      "matched 0 times",
    );
  });
});
