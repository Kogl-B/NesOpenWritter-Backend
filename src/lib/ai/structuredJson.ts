import { jsonrepair } from "jsonrepair";
/** Repair transport/model JSON syntax only. Callers must still validate schema and source evidence. */
export function structuredJson(raw: string): unknown {
  const text = raw
    .trim()
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "");
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(jsonrepair(text));
  }
}
