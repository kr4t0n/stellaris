import { describe, expect, it } from "vitest";
import { z } from "zod";
import composeCases from "../../../ios/fixtures/cases/compose.json?raw";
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

  it("takes what went out of the box once it is answered and keeps what was typed after it", () => {
    // Nothing typed since: the box goes back to what it starts with.
    expect(afterSent("First thought.", 14, "First thought.", "")).toEqual({ text: "", caret: 0 });
    expect(afterSent("  First thought.\n", 17, "First thought.", "@ada ")).toEqual({
      text: "@ada ",
      caret: 5,
    });
    // What follows stays from its first character that isn't blank, the caret among the same ones.
    expect(afterSent("First thought. And a second.", 28, "First thought.", "")).toEqual({
      text: "And a second.",
      caret: 13,
    });
    expect(afterSent("First thought. And a second.", 18, "First thought.", "")).toEqual({
      text: "And a second.",
      caret: 3,
    });
    expect(afterSent(" First thought.\n\n- one\n", 23, "First thought.", "")).toEqual({
      text: "- one\n",
      caret: 6,
    });
    // A caret left inside what went goes to the start of what stays.
    expect(afterSent("First thought. More", 3, "First thought.", "")).toEqual({
      text: "More",
      caret: 0,
    });
    // What the box starts with comes first, unless what stays starts with it already.
    expect(
      afterSent("@ada check the runners and the logs", 35, "@ada check the runners", "@ada "),
    ).toEqual({ text: "@ada and the logs", caret: 17 });
    expect(
      afterSent("@ada check the runners @ada too", 31, "@ada check the runners", "@ada "),
    ).toEqual({ text: "@ada too", caret: 8 });
    // An approval with no note: everything typed while it went stays.
    expect(afterSent(" One more thing.", 16, "", "")).toEqual({
      text: "One more thing.",
      caret: 15,
    });
    expect(afterSent("", 0, "", "")).toEqual({ text: "", caret: 0 });
  });

  it("leaves the box as it is when what went was changed on its way", () => {
    expect(afterSent("Ship the", 8, "Ship teh", "")).toBeNull();
    expect(afterSent("Hey there", 9, "Hello", "")).toBeNull();
    expect(afterSent("Oops. First thought.", 20, "First thought.", "")).toBeNull();
    expect(afterSent("First thought", 13, "First thought.", "")).toBeNull();
  });

  it("lists names as a sentence", () => {
    expect(listed(["desk", "ada"])).toBe("desk and ada");
  });
});
