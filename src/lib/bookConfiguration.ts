import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { prisma } from "./prisma.js";
import {
  bookSettingsRecord,
  editorialBookSettings,
  bookCycleSelection,
  universePresentation,
} from "./bookSettings.js";
import { Prisma } from "@prisma/client";
type Details = z.infer<typeof editorialBookSettings>;
type Selection = z.infer<typeof bookCycleSelection>;
type Presentation = z.infer<typeof universePresentation>;
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
const fail = (message: string) =>
  Object.assign(new Error(message), { statusCode: 409 });
export function configuredBookSettings(
  previous: unknown,
  input: Details,
): Record<string, unknown> {
  const settings = { ...bookSettingsRecord(previous) },
    catalog = bookSettingsRecord(settings.catalog);
  settings.catalog = {
    ...catalog,
    published: input.visibility === "public",
    visibility: input.visibility,
    form: input.form,
    coauthors: input.coauthors,
    genres: input.genres,
    tags: [...new Set(input.tags)],
    authorNote: input.authorNote,
    status: input.status,
    adult: input.adult,
    ...(catalog.cycle && input.cycleBranch !== undefined
      ? { cycleBranch: input.cycleBranch }
      : {}),
    ...(catalog.cycle && input.cycleEntry !== undefined
      ? { cycleEntry: input.cycleEntry }
      : {}),
  };
  settings.readerAccess = {
    ...bookSettingsRecord(settings.readerAccess),
    protectCopy: input.protectCopy,
    download: input.download,
    allowDownload: input.download !== "none",
    comments: input.comments,
  };
  settings.cover = input.cover;
  return settings;
}
export function cycleMembership(
  presentation: Presentation,
  bookId: string,
  selection: Selection,
): Presentation {
  let target =
    selection.mode === "existing"
      ? presentation.cycles.find((c) => c.id === selection.id)
      : undefined;
  if (selection.mode === "existing" && !target)
    throw fail("Цикл не найден. Обновите список циклов.");
  if (selection.mode === "new") {
    const name = selection.name.trim();
    if (
      presentation.cycles.some(
        (c) =>
          c.name.normalize("NFKC").toLocaleLowerCase("ru-RU") ===
          name.normalize("NFKC").toLocaleLowerCase("ru-RU"),
      )
    )
      throw fail("Цикл с таким названием уже есть. Выберите его из списка.");
    if (presentation.cycles.length >= 100)
      throw fail("Во вселенной уже 100 циклов.");
    target = { id: randomUUID(), name, bookIds: [] };
  }
  const cycles = presentation.cycles.map((c) => ({
    ...c,
    bookIds:
      c.id === target?.id && c.bookIds.includes(bookId)
        ? [...c.bookIds]
        : c.bookIds.filter((id) => id !== bookId),
  }));
  if (selection.mode === "new" && target) cycles.push(target);
  if (target) {
    const selected = cycles.find((c) => c.id === target!.id)!;
    if (!selected.bookIds.includes(bookId)) {
      if (selected.bookIds.length >= 500)
        throw fail(
          "В цикле уже 500 книг. Выберите другой цикл или создайте новый.",
        );
      selected.bookIds.push(bookId);
    }
  }
  return { ...presentation, cycles };
}
/** Caller holds the owner lock; changes to catalog and universe membership commit together. */
export async function setBookCycle(
  tx: Tx,
  userId: string,
  rootId: string,
  bookId: string,
  selection: Selection | undefined,
) {
  if (!selection) return;
  const rows = await tx.$queryRaw<
    Array<{ id: string; settings: unknown }>
  >`SELECT id,settings FROM projects WHERE "ownerId"=${userId} AND "deletedAt" IS NULL AND (id=${rootId} OR "universeId"=${rootId}) ORDER BY id FOR UPDATE`;
  const root = rows.find((p) => p.id === rootId);
  if (!root || !rows.some((p) => p.id === bookId))
    throw fail("Книга или вселенная недоступна.");
  const raw = bookSettingsRecord(root.settings).universePresentation;
  const parsed = universePresentation.safeParse(
    raw ?? { avatar: "", cycles: [] },
  );
  if (!parsed.success)
    throw fail("Настройки циклов повреждены. Проверьте настройки вселенной.");
  const next = cycleMembership(parsed.data, bookId, selection);
  const positions = new Map(
    next.cycles.flatMap((c) =>
      c.bookIds.map(
        (id, index) =>
          [
            id,
            {
              cycle: c.name,
              cycleOrder: index + 1,
              cycleId: rootId + ":" + c.id,
            },
          ] as const,
      ),
    ),
  );
  for (const row of rows) {
    const settings = { ...bookSettingsRecord(row.settings) },
      catalog = bookSettingsRecord(settings.catalog),
      position = positions.get(row.id);
    const changed =
      (catalog.cycleId ?? "") !== (position?.cycleId ?? "") ||
      (catalog.cycleOrder ?? null) !== (position?.cycleOrder ?? null) ||
      (catalog.cycle ?? "") !== (position?.cycle ?? "");
    if (changed)
      settings.catalog = {
        ...catalog,
        cycle: position?.cycle ?? "",
        cycleOrder: position?.cycleOrder ?? null,
        cycleId: position?.cycleId ?? "",
        ...((catalog.cycleId ?? "") !== (position?.cycleId ?? "")
          ? { cycleBranch: "", cycleEntry: false }
          : {}),
      };
    if (row.id === rootId) settings.universePresentation = next;
    if (changed || row.id === rootId)
      await tx.project.update({
        where: { id: row.id },
        data: { settings: settings as Prisma.InputJsonValue },
      });
  }
}

export async function enforceCycleEntry(
  tx: Tx,
  userId: string,
  bookId: string,
  catalog: Record<string, unknown>,
) {
  if (
    catalog.cycleEntry !== true ||
    typeof catalog.cycle !== "string" ||
    !catalog.cycle.trim()
  )
    return;
  const scope =
    typeof catalog.cycleId === "string" && catalog.cycleId
      ? Prisma.sql`settings #>> '{catalog,cycleId}'=${catalog.cycleId}`
      : Prisma.sql`COALESCE(settings #>> '{catalog,cycleId}','')='' AND btrim(settings #>> '{catalog,cycle}')=${catalog.cycle.trim()}`;
  await tx.$executeRaw`UPDATE projects SET settings=jsonb_set(settings,'{catalog,cycleEntry}','false'::jsonb) WHERE "ownerId"=${userId} AND id<>${bookId} AND ${scope} AND settings #> '{catalog,cycleEntry}'='true'::jsonb`;
}
