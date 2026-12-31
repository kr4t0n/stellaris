import { capOutput, type AgentEvent } from "@stellaris/shared";
import type { SDKToolUseMessage } from "@cursor/sdk";
import { isDict, str, type Dict } from "./json.js";

/** The tools whose steps go by the name Claude Code gives the same tool, as every CLI's do. */
const TOOL_NAMES: ReadonlyMap<string, string> = new Map([
  ["shell", "Bash"],
  ["read", "Read"],
  ["write", "Write"],
  ["edit", "Edit"],
  ["glob", "Glob"],
  ["grep", "Grep"],
  ["task", "Agent"],
]);

function argsOf(call: SDKToolUseMessage): Dict {
  return isDict(call.args) ? call.args : {};
}

/**
 * A call's name as the board's steps show it. An MCP tool's is in the call's own fields, the server
 * and the tool apart, so a board verb is told by those and never by text.
 */
export function toolNameOf(call: SDKToolUseMessage): string {
  const args = argsOf(call);
  if (call.name === "mcp") {
    const server = str(args["providerIdentifier"]);
    const tool = str(args["toolName"]);
    return server === undefined || tool === undefined ? "mcp" : `mcp__${server}__${tool}`;
  }
  return TOOL_NAMES.get(call.name) ?? call.name;
}

/** The model a call that starts a sub-agent names for it. */
export function subagentModelOf(call: SDKToolUseMessage): string | undefined {
  return call.name === "task" ? str(argsOf(call)["model"]) : undefined;
}

export function callStep(call: SDKToolUseMessage): AgentEvent {
  const args = argsOf(call);
  return {
    type: "tool_call",
    name: toolNameOf(call),
    input: call.name === "mcp" ? (args["args"] ?? {}) : (call.args ?? {}),
  };
}

/**
 * How a call ended. The SDK reports one that a tool refused as a success holding `isError`, and a
 * command that failed as a success holding its exit code.
 */
export function resultStep(call: SDKToolUseMessage): AgentEvent {
  const result = isDict(call.result) ? call.result : {};
  const value = isDict(result["value"]) ? result["value"] : {};
  const exitCode = value["exitCode"];
  const ok =
    call.status === "completed" &&
    result["status"] !== "error" &&
    value["isError"] !== true &&
    (typeof exitCode !== "number" || exitCode === 0);
  const output = outputOf(call, result, value);
  return {
    type: "tool_result",
    name: toolNameOf(call),
    ok,
    ...(output === "" ? {} : { output: capOutput(output) }),
  };
}

function outputOf(call: SDKToolUseMessage, result: Dict, value: Dict): string {
  if (result["status"] === "error") {
    return textOf(result["error"]);
  }
  if (Array.isArray(value["content"])) {
    return value["content"].map(blockText).join("\n");
  }
  if (typeof value["stdout"] === "string") {
    return [value["stdout"], str(value["stderr"]) ?? ""].filter((each) => each !== "").join("\n");
  }
  if (call.name === "task" && Array.isArray(value["conversationSteps"])) {
    // A sub-agent's whole conversation comes back; what it said last is its answer.
    const said = value["conversationSteps"].flatMap((step) => {
      const message = isDict(step) ? step["assistantMessage"] : undefined;
      const text = isDict(message) ? str(message["text"]) : undefined;
      return text === undefined ? [] : [text];
    });
    return said.at(-1) ?? "";
  }
  return textOf(result["value"]);
}

/** An MCP result's block: `{text: {text}}` for text, another key for any other kind. */
function blockText(block: unknown): string {
  const text = isDict(block) && isDict(block["text"]) ? str(block["text"]["text"]) : undefined;
  return text ?? `[${isDict(block) ? Object.keys(block).join(", ") : typeof block}]`;
}

function textOf(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}
