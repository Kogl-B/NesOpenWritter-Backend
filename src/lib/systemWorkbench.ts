import { z } from "zod";
export const SHEET_SCHEMA = "openwritter-system-sheet/v1";
export const effectSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(120),
  kind: z.enum(["buff", "debuff"]),
  key: z.string().min(1).max(16),
  operation: z.enum(["add", "multiply"]),
  value: z.number().finite().min(-1e9).max(1e9),
  enabled: z.boolean().default(true),
  source: z.string().max(300).default(""),
  startChapterId: z.string().nullable().default(null),
  endChapterId: z.string().nullable().default(null),
  startEventId: z.string().nullable().default(null),
  endEventId: z.string().nullable().default(null),
  startMinute: z.number().finite().default(0),
  durationMinutes: z.number().finite().positive().nullable().default(null),
});
export function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}
export function characterTemplate(character: Record<string, any>) {
  const fields = [
    "name",
    "shortName",
    "portraitPath",
    "summary",
    "biography",
    "faction",
    "gender",
    "status",
    "dateOfBirth",
    "dateOfDeath",
    "traits",
    "abilities",
    "metadata",
  ];
  const result = Object.fromEntries(
    fields
      .filter((key) => character[key] !== undefined)
      .map((key) => [key, structuredClone(character[key])]),
  );
  result.metadata = { ...record(result.metadata) };
  delete result.metadata.systemEffects;
  delete result.metadata.systemTemplate;
  return result;
}
/** Three-way template update: keep individual edits; show every conflicting path. */
export function inheritTemplate(
  current: any,
  previous: any,
  next: any,
  path = "",
): { value: any; conflicts: string[] } {
  if (JSON.stringify(current) === JSON.stringify(previous))
    return { value: structuredClone(next), conflicts: [] };
  if (JSON.stringify(previous) === JSON.stringify(next))
    return { value: structuredClone(current), conflicts: [] };
  if (
    Array.isArray(current) &&
    Array.isArray(previous) &&
    Array.isArray(next)
  ) {
    const identity = (row: any) =>
      row && typeof row === "object" ? (row.key ?? row.id) : undefined;
    if (
      [...current, ...previous, ...next].every(
        (row) => typeof identity(row) === "string",
      )
    ) {
      const currentMap = new Map(current.map((row) => [identity(row), row])),
        oldMap = new Map(previous.map((row) => [identity(row), row])),
        newMap = new Map(next.map((row) => [identity(row), row]));
      const value: any[] = [],
        conflicts: string[] = [];
      for (const key of new Set([
        ...next.map(identity),
        ...current.map(identity),
      ])) {
        const merged = inheritTemplate(
          currentMap.get(key),
          oldMap.get(key),
          newMap.get(key),
          `${path}[${key}]`,
        );
        if (merged.value !== undefined) value.push(merged.value);
        conflicts.push(...merged.conflicts);
      }
      return { value, conflicts };
    }
  }
  if (
    current &&
    previous &&
    next &&
    !Array.isArray(current) &&
    !Array.isArray(previous) &&
    !Array.isArray(next) &&
    typeof current === "object" &&
    typeof previous === "object" &&
    typeof next === "object"
  ) {
    const value: Record<string, any> = {},
      conflicts: string[] = [];
    for (const key of new Set([
      ...Object.keys(current),
      ...Object.keys(previous),
      ...Object.keys(next),
    ])) {
      const merged = inheritTemplate(
        current[key],
        previous[key],
        next[key],
        path ? `${path}.${key}` : key,
      );
      if (merged.value !== undefined) value[key] = merged.value;
      conflicts.push(...merged.conflicts);
    }
    return { value, conflicts };
  }
  return { value: structuredClone(current), conflicts: [path || "настройки"] };
}
/** Each book is ordered as a tree, so scenes follow their parent chapter, not a flat sort. */
export function narrativeOrder(
  chapters: Array<{
    id: string;
    parentId: string | null;
    projectId: string;
    orderIndex: number;
  }>,
) {
  const byParent = new Map<string, typeof chapters>();
  for (const row of chapters) {
    const key = row.projectId + ":" + (row.parentId ?? "");
    const group = byParent.get(key) ?? [];
    group.push(row);
    byParent.set(key, group);
  }
  const ordered: string[] = [];
  const seen = new Set<string>();
  function visit(projectId: string, parentId: string | null) {
    for (const c of (
      byParent.get(projectId + ":" + (parentId ?? "")) ?? []
    ).sort((a, b) => a.orderIndex - b.orderIndex || a.id.localeCompare(b.id))) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      ordered.push(c.id);
      visit(projectId, c.id);
    }
  }
  for (const projectId of new Set(chapters.map((c) => c.projectId)))
    visit(projectId, null);
  return ordered;
}

export function activeEffectsAt(
  effects: z.infer<typeof effectSchema>[],
  context: {
    minute: number;
    chapterId?: string | null;
    chapterIds?: string[];
    eventId?: string | null;
    eventIds?: string[];
  },
) {
  const within = (
    start: string | null,
    end: string | null,
    current: string | null | undefined,
    order: string[] | undefined,
  ) => {
    if (!current) return true;
    const at = order?.indexOf(current) ?? -1;
    if (at < 0) return false;
    return (
      (!start ||
        ((order?.indexOf(start) ?? -1) >= 0 && order!.indexOf(start) <= at)) &&
      (!end || ((order?.indexOf(end) ?? -1) >= 0 && at < order!.indexOf(end)))
    );
  };
  return effects.filter(
    (e) =>
      e.enabled &&
      context.minute >= e.startMinute &&
      (e.durationMinutes === null ||
        context.minute < e.startMinute + e.durationMinutes) &&
      within(
        e.startChapterId,
        e.endChapterId,
        context.chapterId,
        context.chapterIds,
      ) &&
      within(e.startEventId, e.endEventId, context.eventId, context.eventIds),
  );
}
