import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

/** Test doubles for the board's MCP endpoint. Not imported by the adapter itself. */

/** How a stub board treats the requests that reach it from now on. */
export interface BoardMode {
  /** Answers with this status, as the route does a token it doesn't know. */
  readonly status?: number | undefined;
  /** Never answers. */
  readonly stall?: boolean | undefined;
  /** Lists no tools. */
  readonly bare?: boolean | undefined;
  /** Treats only the next request so, then answers again. */
  readonly once?: boolean | undefined;
}

export interface StubBoard {
  readonly url: string;
  readonly token: string;
  /** The JSON-RPC methods asked, in order. */
  readonly asked: string[];
  mode: BoardMode;
  close(): Promise<void>;
}

/**
 * The board's `/mcp` as the server runs it: a 401 for any bearer but its token, then a stateless
 * MCP server per request on the SDK's web-standard transport with JSON answers.
 */
export async function startStubBoard(token: string): Promise<StubBoard> {
  const asked: string[] = [];
  const state: { mode: BoardMode } = { mode: {} };
  const server = createServer((request, response) => {
    void (async () => {
      const body = await text(request);
      const method = /"method":"([^"]+)"/.exec(body)?.[1];
      asked.push(method ?? request.method ?? "");
      const { mode } = state;
      if (mode.once === true) {
        state.mode = {};
      }
      if (mode.stall === true) {
        return;
      }
      if (mode.status !== undefined || request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(mode.status ?? 401).end();
        return;
      }
      const mcp = new McpServer({ name: "stub-board", version: "0.0.0-test" });
      if (mode.bare === true) {
        mcp.server.registerCapabilities({ tools: {} });
        mcp.registerTool("none", {}, () => ({ content: [] })).remove();
      } else {
        mcp.registerTool("claim_task", {}, () => ({ content: [] }));
      }
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(transport);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const answer = await transport.handleRequest(
        new Request("http://127.0.0.1/mcp", { method: "POST", headers, body }),
      );
      response
        .writeHead(answer.status, Object.fromEntries(answer.headers))
        .end(Buffer.from(await answer.arrayBuffer()));
      await mcp.close();
    })().catch(() => response.destroy());
  });
  const url = await listen(server);
  return {
    url,
    token,
    asked,
    get mode(): BoardMode {
      return state.mode;
    },
    set mode(mode: BoardMode) {
      state.mode = mode;
    },
    close: async (): Promise<void> => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return `http://127.0.0.1:${port}/mcp`;
}

/** An MCP address on 127.0.0.1 where nothing listens, so a connection is refused. */
export async function closedUrl(): Promise<string> {
  const server = createServer();
  const url = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return url;
}
