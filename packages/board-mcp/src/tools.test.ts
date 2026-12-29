import { MEMBER_VERBS, RoleCharterSchema, SEED_ROLES } from "@stellaris/shared";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BOARD_TOOLS, boardTools, toolsForRole } from "./index.js";

/** What a tool list says of subscribe. */
function subscribe(tools: ReturnType<typeof boardTools>): string | undefined {
  return tools.find((tool) => tool.name === "subscribe")?.description;
}

describe("board tools", () => {
  it("defines one tool per verb with a description", () => {
    expect(BOARD_TOOLS).toHaveLength(33);
    for (const tool of BOARD_TOOLS) {
      expect(tool.description.length).toBeGreaterThan(10);
    }
  });

  it("hides governance tools from the concierge and shows them to the user", () => {
    const concierge = SEED_ROLES.find((role) => role.name === "concierge");
    const user = SEED_ROLES.find((role) => role.name === "user");
    if (concierge === undefined || user === undefined) {
      throw new Error("seed roles missing");
    }
    const conciergeTools = toolsForRole(concierge).map((tool) => tool.name);
    expect(conciergeTools).not.toContain("approve");
    // Archiving is the user's alone for now; the concierge proposes it instead.
    expect(conciergeTools).not.toContain("archive_project");
    expect(conciergeTools).toEqual(expect.arrayContaining(["plan_task", "configure_project"]));
    expect(toolsForRole(user).map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["approve", "archive_project"]),
    );
  });

  it("shows read_image to every member, taking an image's id or its image: address", () => {
    const engineer = RoleCharterSchema.parse({
      name: "engineer",
      purpose: "Builds.",
      verbs: MEMBER_VERBS,
    });
    for (const role of [...SEED_ROLES, engineer]) {
      expect(toolsForRole(role).map((tool) => tool.name)).toContain("read_image");
    }
    const tool = BOARD_TOOLS.find((each) => each.name === "read_image");
    expect(tool?.description).toContain("Open the path with your file tools to see the image.");
    // The schema the tool list shows a CLI says both forms, since it holds no transform.
    expect(z.toJSONSchema(tool?.inputSchema ?? z.never())).toMatchObject({
      properties: {
        image_id: { type: "string", pattern: "^(?:image:)?[0-9A-HJKMNP-TV-Z]{26}$" },
      },
      required: ["image_id"],
    });
  });

  it("shows body and edits as the two ways to write a text, neither required by its schema", () => {
    for (const name of ["write_knowledge", "update_dashboard"]) {
      const tool = BOARD_TOOLS.find((each) => each.name === name);
      expect(tool?.description).toContain("pass edits instead, at most 100 a call");
      const schema = z.toJSONSchema(tool?.inputSchema ?? z.never());
      expect(schema).toMatchObject({
        type: "object",
        properties: {
          body: { type: "string" },
          edits: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: {
              properties: { old: { type: "string" }, new: { type: "string" } },
              required: ["old", "new"],
            },
          },
        },
      });
      expect(schema.required).not.toContain("body");
      expect(schema.required).not.toContain("edits");
    }
  });

  it("describes subscribe at the channel wait the server runs with, for every role", () => {
    expect(subscribe(BOARD_TOOLS)).toContain("wakes you only once it is a day old.");
    const hourly = boardTools({ channelPostWaitMs: 3_600_000 });
    expect(subscribe(hourly)).toContain("wakes you only once it is an hour old.");
    expect(subscribe(boardTools({ channelPostWaitMs: 0 }))).toContain(
      "wakes you at your next heartbeat.",
    );
    const steward = SEED_ROLES.find((role) => role.name === "steward");
    if (steward === undefined) {
      throw new Error("seed roles missing");
    }
    expect(subscribe(toolsForRole(steward, hourly))).toContain("once it is an hour old.");
  });

  it("shows remove_skill to the steward and the user alone", () => {
    const holders = SEED_ROLES.filter((role) =>
      toolsForRole(role).some((tool) => tool.name === "remove_skill"),
    ).map((role) => role.name);
    expect(holders).toEqual(["user", "steward"]);
  });
});
