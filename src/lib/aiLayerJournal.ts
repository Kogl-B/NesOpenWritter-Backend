import { z } from "zod";
/** Exact field and identity journal. No full-project restore can overwrite newer author edits. */
export type Value = Record<string, any>;
export type LayerSnapshot = {
  characters: Value[];
  events: Value[];
  tables: Value[];
};
export type FieldChange = {
  path: string[];
  before: { exists: boolean; value?: any };
  after: { exists: boolean; value?: any };
};
export type LayerChange = {
  kind: "character" | "event" | "table" | "row";
  id: string;
  tableId?: string;
  label: string;
  before: Value | null;
  after: Value | null;
  fields: FieldChange[];
};
export class LayerConflict extends Error {
  readonly code = "AI_LAYER_CONFLICT";
  constructor(
    public conflicts: Array<{ label: string; path?: string }>,
    message = "Данные изменились после применения ИИ. Сначала отмените более поздний слой или согласуйте ручные правки. Ничего не изменено.",
  ) {
    super(message);
  }
}
const object = (v: any): v is Value =>
  v !== null && typeof v === "object" && !Array.isArray(v);
export function clean(value: any): any {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(clean);
  if (object(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, clean(value[k])]),
    );
  return value;
}
export const equal = (a: any, b: any) =>
  JSON.stringify(clean(a)) === JSON.stringify(clean(b));
const side = (value: any) =>
  value === undefined ? { exists: false } : { exists: true, value };
function fields(
  before: Value,
  after: Value,
  path: string[] = [],
): FieldChange[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(
    (k) => {
      const b = before[k],
        a = after[k],
        p = [...path, k];
      if (equal(b, a)) return [];
      if (object(b) && object(a)) return fields(b, a, p);
      return [{ path: p, before: side(b), after: side(a) }];
    },
  );
}
export function getField(obj: any, path: string[]) {
  let v = obj;
  for (const k of path) v = v?.[k];
  return side(v);
}
function setField(
  obj: Value,
  path: string[],
  value: { exists: boolean; value?: any },
) {
  let target = obj;
  for (const p of path.slice(0, -1)) {
    if (!object(target[p])) target[p] = {};
    target = target[p];
  }
  const last = path.at(-1)!;
  if (value.exists) target[last] = structuredClone(value.value);
  else delete target[last];
}
const metadata = (t: Value) =>
  Object.fromEntries(Object.entries(t).filter(([k]) => k !== "rows"));
export function journal(
  before: LayerSnapshot,
  after: LayerSnapshot,
): LayerChange[] {
  const changes: LayerChange[] = [];
  for (const [key, kind] of [
    ["characters", "character"],
    ["events", "event"],
  ] as const) {
    const previous = new Map(before[key].map((v) => [v.id, clean(v)]));
    for (const item of after[key]) {
      const a = clean(item),
        b = previous.get(a.id) ?? null;
      if (!equal(b, a))
        changes.push({
          kind,
          id: a.id,
          label: a.name,
          before: b,
          after: a,
          fields: b ? fields(b, a) : [],
        });
    }
  }
  const previous = new Map(before.tables.map((t) => [t.id, t]));
  for (const t of after.tables) {
    const old = previous.get(t.id),
      a = clean(metadata(t)),
      b = old ? clean(metadata(old)) : null;
    if (!equal(a, b))
      changes.push({
        kind: "table",
        id: t.id,
        label: t.title,
        before: b,
        after: a,
        fields: b ? fields(b, a) : [],
      });
    const rows = new Map((old?.rows ?? []).map((r: Value) => [r.id, r]));
    for (const r of t.rows ?? []) {
      const rb = rows.get(r.id) ?? null,
        ra = clean(r);
      if (!equal(rb, ra))
        changes.push({
          kind: "row",
          id: r.id,
          tableId: t.id,
          label:
            t.title +
            " · " +
            String(Object.values(r.cells ?? {})[0] ?? r.id).slice(0, 100),
          before: rb ? clean(rb) : null,
          after: ra,
          fields: rb ? fields(rb, ra) : [],
        });
    }
  }
  return changes;
}
export function changeTarget(
  snapshot: LayerSnapshot,
  c: LayerChange,
): Value | undefined {
  if (c.kind === "row")
    return snapshot.tables
      .find((t) => t.id === c.tableId)
      ?.rows?.find((r: Value) => r.id === c.id);
  const key =
    c.kind === "character"
      ? "characters"
      : c.kind === "event"
        ? "events"
        : "tables";
  const value = snapshot[key].find((v) => v.id === c.id);
  return value && c.kind === "table" ? metadata(value) : value;
}
export function transform(
  snapshot: LayerSnapshot,
  changes: LayerChange[],
  direction: "apply" | "revert",
): LayerSnapshot {
  const conflicts: LayerConflict["conflicts"] = [];
  for (const c of changes) {
    const expected = direction === "apply" ? c.before : c.after,
      current = changeTarget(snapshot, c);
    if (expected === null) {
      if (current) conflicts.push({ label: c.label });
      const normalize = (s: any) =>
        String(s ?? "")
          .normalize("NFKC")
          .toLocaleLowerCase("ru")
          .replace(/[^\p{L}\p{N}]+/gu, " ")
          .trim();
      if (
        c.kind === "character" &&
        c.after &&
        snapshot.characters.some(
          (p) =>
            p.id !== c.id && normalize(p.name) === normalize(c.after!.name),
        )
      )
        conflicts.push({ label: c.label, path: "Имя уже используется" });
      continue;
    }
    if (!current) {
      conflicts.push({ label: c.label });
      continue;
    }
    if (c.before === null || c.after === null) {
      if (!equal(current, expected)) conflicts.push({ label: c.label });
    } else
      for (const field of c.fields) {
        if (
          !equal(
            getField(current, field.path),
            direction === "apply" ? field.before : field.after,
          )
        )
          conflicts.push({ label: c.label, path: field.path.join(".") });
      }
  }
  if (conflicts.length) throw new LayerConflict(conflicts.slice(0, 30));
  const next = structuredClone(snapshot),
    ordered = direction === "apply" ? changes : [...changes].reverse();
  for (const c of ordered) {
    const target = direction === "apply" ? c.after : c.before;
    const list =
      c.kind === "row"
        ? next.tables.find((t) => t.id === c.tableId)?.rows
        : c.kind === "table"
          ? next.tables
          : c.kind === "character"
            ? next.characters
            : next.events;
    if (!list) throw new LayerConflict([{ label: c.label }]);
    const i = list.findIndex((v: Value) => v.id === c.id);
    if (target === null) {
      if (c.kind === "table" && list[i]?.rows?.length)
        throw new LayerConflict(
          [{ label: c.label }],
          "В блок добавлены другие строки. Удаление слоя отменено, чтобы сохранить их.",
        );
      list.splice(i, 1);
    } else if (i < 0)
      list.push(
        c.kind === "table"
          ? { ...structuredClone(target), rows: [] }
          : structuredClone(target),
      );
    else if (c.before === null || c.after === null) {
      const rows = c.kind === "table" ? list[i].rows : undefined;
      list[i] = { ...structuredClone(target), ...(rows ? { rows } : {}) };
    } else
      for (const field of c.fields)
        setField(
          list[i],
          field.path,
          direction === "apply" ? field.after : field.before,
        );
  }
  return next;
}
export function assertProjection(
  expected: LayerSnapshot,
  actual: LayerSnapshot,
) {
  const ordered = (s: LayerSnapshot) => ({
    ...s,
    characters: [...s.characters].sort((a, b) => a.id.localeCompare(b.id)),
    events: [...s.events].sort((a, b) => a.id.localeCompare(b.id)),
  });
  if (!equal(ordered(expected), ordered(actual)))
    throw new Error("AI_LAYER_JOURNAL_INVALID");
}

const sideSchema = z
  .object({ exists: z.boolean(), value: z.unknown().optional() })
  .refine((v) => !v.exists || v.value !== undefined);
const fieldSchema = z.object({
  path: z
    .array(
      z
        .string()
        .min(1)
        .refine((k) => !["__proto__", "prototype", "constructor"].includes(k)),
    )
    .min(1),
  before: sideSchema,
  after: sideSchema,
});
const changeSchema = z
  .object({
    kind: z.enum(["character", "event", "table", "row"]),
    id: z.string().min(1),
    tableId: z.string().optional(),
    label: z.string(),
    before: z.record(z.string(), z.unknown()).nullable(),
    after: z.record(z.string(), z.unknown()).nullable(),
    fields: z.array(fieldSchema),
  })
  .refine((c) => c.kind !== "row" || !!c.tableId);
export function assertLayerChanges(
  value: unknown,
): asserts value is LayerChange[] {
  if (!z.array(changeSchema).safeParse(value).success)
    throw Error("AI_LAYER_JOURNAL_INVALID");
}
