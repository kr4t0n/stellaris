export type Dict = Record<string, unknown>;

export function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** An object as JSON holds it, for an SDK option typed so. */
export function jsonObject(value: Dict): Record<string, JsonValue> {
  return JSON.parse(JSON.stringify(value));
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
