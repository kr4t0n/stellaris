import { describe, expect, it } from "vitest";
import { z } from "zod";
import sentCases from "../../../ios/fixtures/cases/after-sent.json?raw";
import composeCases from "../../../ios/fixtures/cases/compose.json?raw";
import trimCases from "../../../ios/fixtures/cases/trim.json?raw";
import uploadCases from "../../../ios/fixtures/cases/uploads.json?raw";
import {
  afterSent,
  completeMention,
  draftImages,
  insertAt,
  listed,
  mentionAt,
  removeDraftImage,
  settleUpload,
  uploadingImage,
  uploadPlaceholder,
} from "./compose.js";

describe("composing", () => {
  it("finds the mention being typed and completes it", () => {
    expect(mentionAt("hey @ad", 7)).toEqual({ start: 4, prefix: "ad" });
    expect(mentionAt("hey @", 5)).toEqual({ start: 4, prefix: "" });
    expect(mentionAt("mail a@b", 8)).toBeNull();
    expect(mentionAt("hey ada", 7)).toBeNull();
    expect(completeMention("hey @ad, look", 7, 4, "ada")).toEqual({
      text: "hey @ada , look",
      caret: 9,
    });
  });

  // The iOS app's port runs the same table (apps/ios/fixtures/cases).
  it("agrees with the case table the iOS port runs", () => {
    const cases = z
      .object({
        name: z.string(),
        text: z.string(),
        caret: z.number(),
        mention: z.object({ start: z.number(), prefix: z.string() }).nullable(),
        completed: z.object({ name: z.string(), text: z.string(), caret: z.number() }).optional(),
      })
      .array()
      .parse(JSON.parse(composeCases));
    expect(cases.length).toBeGreaterThan(10);
    expect(
      cases.map((each) => {
        const mention = mentionAt(each.text, each.caret);
        const name = each.completed?.name;
        return {
          name: each.name,
          mention,
          completed:
            mention === null || name === undefined
              ? undefined
              : { name, ...completeMention(each.text, each.caret, mention.start, name) },
        };
      }),
    ).toEqual(
      cases.map((each) => ({ name: each.name, mention: each.mention, completed: each.completed })),
    );
  });

  // The iOS app's port runs the same table (apps/ios/fixtures/cases).
  it("holds an image's place while it uploads, then puts its markdown there, as the iOS port does", () => {
    const Draft = z.object({ text: z.string(), caret: z.number() });
    const Image = z.object({
      kind: z.enum(["kept", "uploading"]),
      start: z.number(),
      text: z.string(),
      id: z.string().nullable(),
      alt: z.string(),
    });
    const cases = z
      .object({
        placeholders: z
          .object({ name: z.string(), file: z.string(), placeholder: z.string() })
          .array(),
        inserts: z
          .object({
            name: z.string(),
            text: z.string(),
            start: z.number(),
            end: z.number(),
            inserted: z.string(),
            result: Draft,
          })
          .array(),
        settles: z
          .object({
            name: z.string(),
            text: z.string(),
            caret: z.number(),
            placeholder: z.string(),
            markdown: z.string(),
            result: Draft.nullable(),
          })
          .array(),
        drafts: z
          .object({
            name: z.string(),
            text: z.string(),
            held: z.string().array(),
            images: Image.array(),
          })
          .array(),
        removals: z
          .object({
            name: z.string(),
            text: z.string(),
            caret: z.number(),
            image: Image,
            result: Draft,
          })
          .array(),
        numbered: z
          .object({
            name: z.string(),
            file: z.string(),
            text: z.string(),
            held: z.string().array(),
            placeholder: z.string(),
          })
          .array(),
      })
      .parse(JSON.parse(uploadCases));
    expect(cases.settles.length).toBeGreaterThan(5);
    for (const each of cases.placeholders) {
      expect({ name: each.name, placeholder: uploadingImage(each.file) }).toEqual({
        name: each.name,
        placeholder: each.placeholder,
      });
    }
    for (const each of cases.inserts) {
      expect({
        name: each.name,
        result: insertAt(each.text, each.start, each.end, each.inserted),
      }).toEqual({
        name: each.name,
        result: each.result,
      });
    }
    for (const each of cases.numbered) {
      expect({
        name: each.name,
        placeholder: uploadPlaceholder(each.file, each.text, each.held),
      }).toEqual({
        name: each.name,
        placeholder: each.placeholder,
      });
    }
    for (const each of cases.drafts) {
      expect({ name: each.name, images: draftImages(each.text, each.held) }).toEqual({
        name: each.name,
        images: each.images,
      });
    }
    for (const each of cases.removals) {
      expect({
        name: each.name,
        result: removeDraftImage(each.text, each.caret, each.image),
      }).toEqual({
        name: each.name,
        result: each.result,
      });
    }
    for (const each of cases.settles) {
      expect({
        name: each.name,
        result: settleUpload(each.text, each.caret, each.placeholder, each.markdown),
      }).toEqual({ name: each.name, result: each.result });
    }
  });

  // The iOS app's port runs the same table (apps/ios/fixtures/cases).
  it("takes what went out of the box once it is answered, as the iOS port does", () => {
    const cases = z
      .object({
        name: z.string(),
        text: z.string(),
        caret: z.number(),
        sent: z.string(),
        initial: z.string(),
        result: z.object({ text: z.string(), caret: z.number() }).nullable(),
      })
      .array()
      .parse(JSON.parse(sentCases));
    expect(cases.length).toBeGreaterThan(15);
    expect(
      cases.map((each) => ({
        name: each.name,
        result: afterSent(each.text, each.caret, each.sent, each.initial),
      })),
    ).toEqual(cases.map((each) => ({ name: each.name, result: each.result })));
  });

  // The box sends `text.trim()`, the blanks `afterSent` reads, and the iOS app holds its own trim
  // (`trimmedAsJavaScript`) to the same table, so both send the same text of the same draft.
  it("trims what the box sends as the iOS app trims it", () => {
    const cases = z
      .object({ name: z.string(), text: z.string(), result: z.string() })
      .array()
      .parse(JSON.parse(trimCases));
    expect(cases.length).toBeGreaterThan(5);
    expect(cases.map((each) => ({ name: each.name, result: each.text.trim() }))).toEqual(
      cases.map((each) => ({ name: each.name, result: each.result })),
    );
  });

  it("lists names as a sentence", () => {
    expect(listed(["desk", "ada"])).toBe("desk and ada");
  });
});
