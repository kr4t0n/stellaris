import { createHash } from "node:crypto";
import type { TextEdit } from "@stellaris/shared";
import { BoardError } from "./errors.js";
import { storedBody } from "./fs.js";

/**
 * How often `part` occurs in `text`, overlapping places included, since an edit could mean any of
 * them, and where the first begins. Knuth-Morris-Pratt, whose time is linear: over a megabyte of
 * one repeated letter a loop of `indexOf` can run for a minute, with the whole server waiting.
 */
function occurrences(text: string, part: string): { count: number; first: number } {
  // For each prefix of `part`, how long the longest proper prefix is that also ends it.
  const borders = new Uint32Array(part.length);
  let matched = 0;
  const advance = (unit: number): void => {
    while (matched > 0 && part.charCodeAt(matched) !== unit) {
      matched = borders[matched - 1] ?? 0;
    }
    if (part.charCodeAt(matched) === unit) {
      matched += 1;
    }
  };
  for (let at = 1; at < part.length; at += 1) {
    advance(part.charCodeAt(at));
    borders[at] = matched;
  }
  matched = 0;
  let count = 0;
  let first = -1;
  for (let at = 0; at < text.length; at += 1) {
    advance(text.charCodeAt(at));
    if (matched === part.length) {
      count += 1;
      first = first === -1 ? at + 1 - part.length : first;
      matched = borders[matched - 1] ?? 0;
    }
  }
  return { count, first };
}

/**
 * `text` with every edit made in order, each on what the ones before it left, or a refusal that
 * names the edit whose old text is not there exactly once. `subject` is what the text is of.
 */
export function applyEdits(text: string, edits: readonly TextEdit[], subject: string): string {
  let edited = text;
  for (const [index, edit] of edits.entries()) {
    const { count, first } = occurrences(edited, edit.old);
    if (count !== 1) {
      throw new BoardError(
        "VALIDATION",
        `edit ${index + 1} of ${edits.length} to ${subject} matched ${count} times, not once, so nothing was written. Its old text must be in the text below the frontmatter exactly once, as the edits before it left it.`,
      );
    }
    edited = edited.slice(0, first) + edit.new + edited.slice(first + edit.old.length);
  }
  if (edited.trim() === "") {
    throw new BoardError("VALIDATION", `the edits leave ${subject} empty, so nothing was written`);
  }
  return edited;
}

/** The SHA-256, in hex, of a body's UTF-8 bytes as its file holds them. */
export function bodySha256(body: string): string {
  return createHash("sha256").update(storedBody(body), "utf8").digest("hex");
}
