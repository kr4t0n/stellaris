import { BoardError } from "@stellaris/board-core";
import type { Context } from "hono";

/**
 * A request's body, parsed as JSON. One that isn't JSON is the client's mistake, so it is refused
 * with a 400, which the log leaves out; any other failure to read it is thrown as it came.
 */
export async function jsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new BoardError("VALIDATION", "the request body is not JSON");
    }
    throw error;
  }
}
