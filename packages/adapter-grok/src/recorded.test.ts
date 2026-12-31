import { TurnControl, type TurnRequest } from "@stellaris/runner-core";
import type { AgentEvent } from "@stellaris/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startStubBoard, type StubBoard } from "./testing/board.js";
import type { Line } from "./testing/fake-sdk.js";
import { recorded, reports, society, stepsOf, TASK, type Society } from "./testing/harness.js";

/**
 * Turns played from what `@cursor/sdk` 1.7.0 reported on 2026-12-30 of real runs on `grok-4.7` and
 * `composer-2.5`, against a stand-in board, its ids and times replaced. Those runs asked for a
 * status object of three fields, `summary`, `claimsHeld`, and `needsUserDecision`, or for none.
 */

let board: StubBoard;
let place: Society;

beforeEach(async () => {
  board = await startStubBoard("turn-token");
  place = await society(board);
});

afterEach(async () => {
  await place.close();
  await board.close();
});

async function play(
  lines: Line[],
  model: string,
  onEvent?: (event: AgentEvent, control: TurnControl) => void,
) {
  const backend = await place.backend({ lines });
  const control = new TurnControl();
  const request: TurnRequest = await place.request();
  return backend.runTurn(
    { ...request, spec: { ...request.spec, model } },
    (event) => onEvent?.(event, control),
    control,
  );
}

const boardSteps = [
  ["call", "mcp__board__claim_task", { task_id: TASK }],
  ["result", "mcp__board__claim_task", true, `{"id":"${TASK}","status":"claimed"}`],
  ["call", "mcp__board__post_message", { channel: "general", body: "hello" }],
  ["result", "mcp__board__post_message", true, `{"id":"${TASK}","body":"hello"}`],
  ["call", "mcp__board__advance_task", { task_id: TASK }],
  ["result", "mcp__board__advance_task", false, "You hold no stage of this task."],
];
const status = { summary: "PELICAN ZEBRA", claimsHeld: [TASK], needsUserDecision: false };

describe("a recorded run", () => {
  it("on Grok calls the board and ends with the schema's object", async () => {
    const result = await play(await recorded("board-tools"), "grok-4.7");
    expect(result).toMatchObject({
      exitReason: "completed",
      status,
      usage: { inputTokens: 33_747, outputTokens: 415, cacheReadTokens: 34_176 },
      contextTokens: 13_832,
    });
    expect(stepsOf(result.events)).toEqual(boardSteps);
  });

  it("on Composer calls the board, two calls at once, and ends with the object it was asked for", async () => {
    const result = await play(await recorded("composer"), "composer-2.5");
    expect(result).toMatchObject({ exitReason: "completed", status, model: "composer-2.5" });
    const steps = stepsOf(result.events).filter(([, name]) => String(name).startsWith("mcp__"));
    expect(steps).toHaveLength(boardSteps.length);
    expect(steps).toEqual(expect.arrayContaining(boardSteps));
  });

  it("starts a sub-agent on an offered model and shows its last words as the call's result", async () => {
    const { exitReason, events } = await play(
      [...(await recorded("subagent")), ...reports()],
      "grok-4.7",
    );
    expect(exitReason).toBe("completed");
    const [call, result] = stepsOf(events);
    expect(call).toMatchObject(["call", "Agent", { model: "grok-4.7-low" }]);
    expect(result).toMatchObject(["result", "Agent", true, expect.stringContaining("sub-ok")]);
  });

  it("takes a steer after the command that was running, before the model's last message", async () => {
    const { events } = await play(
      [...(await recorded("steered")), ...reports()],
      "grok-4.7",
      (event, control) => {
        if (event.type === "tool_call") {
          void control.steer({ id: "steer-1", text: "Also include the word BANANA." });
        }
      },
    );
    expect(events.map((event) => event.type).slice(1, 6)).toEqual([
      "text",
      "tool_call",
      "tool_result",
      "steered",
      "text",
    ]);
    expect(events[5]).toMatchObject({ delta: expect.stringContaining("BANANA") });
  });

  it("stops in the middle of a command", async () => {
    const result = await play(await recorded("stopped"), "grok-4.7", (event, control) => {
      if (event.type === "tool_call") control.stop();
    });
    expect(result).toMatchObject({ exitReason: "stopped", status: null });
    expect(stepsOf(result.events)).toEqual([
      ["call", "Bash", expect.objectContaining({ command: "sleep 97" })],
    ]);
  });

  it.each([
    ["composer-schema-refused", /^outputSchema is not supported for model composer-2\.5/],
    ["request-blocked", /^Request blocked /],
  ])("that the service refused fails for good, in its words: %s", async (name, words) => {
    const result = await play(await recorded(name), "grok-4.7");
    expect(result).toMatchObject({ exitReason: "error", error: expect.stringMatching(words) });
    expect(result).not.toHaveProperty("transient");
    expect(result).not.toHaveProperty("quota");
  });
});
