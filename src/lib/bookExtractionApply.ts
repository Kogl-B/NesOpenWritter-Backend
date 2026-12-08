import { extractedTablePosition } from "./bookTablePlacement.js";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { checkedBookExtraction } from "./ai/bookExtract.js";
import { resolveBookCharacter } from "./bookCharacterIdentity.js";
export const obj = (v: unknown): Record<string, any> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, any>)
    : {};
export function manuscriptText(v: unknown): string {
  const n = obj(v);
  if (typeof n.text === "string") return n.text;
  const parts = Array.isArray(n.content) ? n.content.map(manuscriptText) : [];
  return (
    parts.join(n.type === "doc" ? "\n\n" : "") +
    (n.type === "hardBreak" ? "\n" : "")
  );
}
export function chapterText(
  chapter: { id: string; content: unknown },
  all: Array<{ parentId: string | null; content: unknown }>,
) {
  return [
    manuscriptText(chapter.content),
    ...all
      .filter((c) => c.parentId === chapter.id)
      .map((c) => manuscriptText(c.content)),
  ]
    .filter(Boolean)
    .join("\n\n");
}
function table(
  title: string,
  columns: string[],
  rows: string[][],
  id: string,
  index: number,
  document?: string,
) {
  return {
    id,
    title,
    columns: columns.map((name, i) => ({
      id: "c" + i,
      name,
      kind: "text",
      width: 240,
      options: [],
    })),
    rows: rows.map((cells, i) => ({
      id: id + "-r" + i,
      eventId: "",
      locationId: "",
      cells: Object.fromEntries(cells.map((v, j) => ["c" + j, v])),
    })),
    titleColumnId: "c0",
    coverColumnId: "",
    descriptionColumnId: "c1",
    pictureColumnIds: [],
    view: "sheet",
    cardColumns: 2,
    readList: 180,
    readFrame: null,
    x: 60 + (index % 4) * 640,
    y: 60 + Math.floor(index / 4) * 540,
    w: 620,
    h: 500,
    ...(document ? { document } : {}),
  };
}
/** Writes extraction inside the caller's locked transaction. Layer journaling owns commit. */
export async function writeBookExtraction(
  tx: Prisma.TransactionClient,
  job: { id: string; projectId: string; request: unknown; result: unknown },
  rootId: string,
) {
  const jobId = job.id,
    result = obj(job.result);
  const input = obj(job.request),
    unit = await tx.chapter.findFirst({
      where: {
        id: String(input.sourceChapterId),
        projectId: job.projectId,
      },
    });
  if (!unit) throw Error("Исходная глава удалена");
  const chapters = await tx.chapter.findMany({
    where: { projectId: job.projectId },
    orderBy: { orderIndex: "asc" },
    select: { id: true, parentId: true, content: true },
  });
  if (chapterText(unit, chapters) !== input.context)
    throw Error(
      "Текст главы изменился после запуска. Извлечённое сохранено в отчёте; запустите обработку актуального текста.",
    );
  if (result.qualityVersion !== 4)
    throw Error(
      "BOOK_EXTRACTION_RECHECK_REQUIRED: Обработайте главу заново: старый отчёт не содержит проверки имён, состояния и участия.",
    );
  const known = obj(result).identityContext ?? [];
  const extraction = checkedBookExtraction(
    JSON.stringify(result.extraction),
    String(input.context),
    [
      ...known,
      ...obj(result.extraction).characters.filter((c: any) => c.identityKey),
    ],
    true,
  );
  const [root] = await tx.$queryRaw<
    Array<{ settings: unknown }>
  >`SELECT settings FROM projects WHERE id=${rootId} FOR UPDATE`;
  if (!root) throw Error("Вселенная не найдена");
  const settings = obj(root.settings),
    people = await tx.character.findMany({ where: { projectId: rootId } });
  const ids = new Map<string, string>(),
    counts = {
      charactersCreated: 0,
      charactersUpdated: 0,
      eventsCreated: 0,
      materialsCreated: 0,
      tablesCreated: 0,
    };
  const source = (quote: string) => ({
    jobId,
    bookId: job.projectId,
    chapterId: unit.id,
    quote,
  });
  for (const c of extraction.characters) {
    const existing = resolveBookCharacter(people, c, job.projectId) as
      | (typeof people)[number]
      | undefined;
    const meta = structuredClone(obj(existing?.metadata)),
      descriptions = { ...obj(meta.descriptions) };
    meta.aliases = [...new Set([...(meta.aliases ?? []), ...c.aliases])];
    meta.bookVerifiedAliases = [
      ...new Set([...(meta.bookVerifiedAliases ?? []), ...c.aliases]),
    ];
    meta.bookNicknameAliases = [
      ...new Set([
        ...(meta.bookNicknameAliases ?? []),
        ...c.aliasEvidence
          .filter((e) => e.kind === "nickname")
          .map((e) => e.alias),
      ]),
    ];
    meta.bookIdentityKeys = [
      ...(meta.bookIdentityKeys ?? []).filter(
        (k: any) => !(k.bookId === job.projectId && k.key === c.identityKey),
      ),
      { bookId: job.projectId, key: c.identityKey },
    ];
    meta.bookSources = [...(meta.bookSources ?? []), source(c.quote)].slice(
      -100,
    );
    meta.bookFacts = [
      ...(meta.bookFacts ?? []).filter((f: any) => f.jobId !== jobId),
      {
        ...source(c.quote),
        order: unit.orderIndex,
        biography: c.biography,
        appearance: c.appearance,
        habits: c.habits,
        peculiarities: c.peculiarities,
        outlook: c.outlook,
        state: c.state,
      },
    ];
    const facts = [...meta.bookFacts].sort(
      (a: any, b: any) =>
        a.bookId.localeCompare(b.bookId) ||
        a.order - b.order ||
        a.jobId.localeCompare(b.jobId),
    );
    const managed = { ...obj(meta.bookManagedFields) },
      data: Record<string, any> = {};
    const combine = (field: string) =>
      [...new Set(facts.map((f: any) => f[field]?.text).filter(Boolean))].join(
        "\n\n",
      );
    const biography = combine("biography");
    if (
      biography &&
      (!existing?.biography || existing.biography === managed.biography)
    ) {
      data.biography = biography;
      managed.biography = biography;
    }
    for (const field of ["appearance", "habits", "peculiarities", "outlook"]) {
      const value = combine(field);
      if (
        value &&
        (!descriptions[field] || descriptions[field] === managed[field])
      ) {
        descriptions[field] = value;
        managed[field] = value;
      }
    }
    const states = facts.filter(
      (f: any) => f.bookId === job.projectId && f.state,
    );
    const state = states.at(-1)?.state;
    if (state && (!existing || existing.status === managed.status)) {
      data.status = state.value;
      managed.status = state.value;
    }
    if (!existing && !state) managed.status = "alive";
    meta.descriptions = descriptions;
    meta.bookManagedFields = managed;
    let saved;
    if (existing) {
      saved = await tx.character.update({
        where: { id: existing.id },
        data: { ...data, metadata: meta as Prisma.InputJsonValue },
      });
      people[people.findIndex((p) => p.id === existing.id)] = saved;
      counts.charactersUpdated++;
    } else {
      saved = await tx.character.create({
        data: {
          projectId: rootId,
          name: c.name,
          biography: "",
          ...data,
          metadata: meta as Prisma.InputJsonValue,
          aiCreated: true,
        },
      });
      people.push(saved);
      counts.charactersCreated++;
    }
    for (const n of [c.name, ...c.aliases]) {
      ids.set(n, saved.id);
    }
  }
  for (const e of extraction.events) {
    const key = createHash("sha256")
      .update(unit.id + "\n" + e.quote + "\n" + e.name)
      .digest("hex");
    if (
      await tx.timelineEvent.findFirst({
        where: {
          projectId: rootId,
          metadata: { path: ["bookExtractionKey"], equals: key },
        },
      })
    )
      continue;
    await tx.timelineEvent.create({
      data: {
        projectId: rootId,
        name: e.name,
        description: e.description,
        at: e.at,
        metadata: {
          bookExtractionKey: key,
          source: source(e.quote),
          mentions: e.mentions,
          participantEvidence: e.participants,
        } as Prisma.InputJsonValue,
        characters: {
          create: e.characters.flatMap((n) =>
            ids.has(n) ? [{ characterId: ids.get(n)! }] : [],
          ),
        },
      },
    });
    counts.eventsCreated++;
  }
  const tables = Array.isArray(settings.worldTables)
    ? structuredClone(settings.worldTables)
    : [];
  const stableId = (key: string) =>
    "book-" +
    createHash("sha256")
      .update(job.projectId + "\n" + key)
      .digest("hex")
      .slice(0, 20);
  const ensureCapacity = () => {
    if (tables.length >= 40)
      throw Error(
        "На холсте уже 40 таблиц. Освободите место и повторите заполнение из отчёта.",
      );
  };
  for (const m of extraction.materials) {
    const id = stableId("materials");
    let t = tables.find((t) => t.id === id);
    if (!t) {
      ensureCapacity();
      t = table(
        "Материалы книги",
        ["Заголовок", "Текст"],
        [],
        id,
        tables.length,
        "sections",
      );
      t.columns = [
        {
          id: "title",
          name: "Заголовок",
          kind: "text",
          width: 240,
          options: [],
        },
        {
          id: "body",
          name: "Текст",
          kind: "text",
          width: 400,
          options: [],
        },
        {
          id: "section",
          name: "Раздел",
          kind: "text",
          width: 100,
          options: [],
        },
      ];
      t.titleColumnId = "title";
      t.descriptionColumnId = "body";
      Object.assign(t, extractedTablePosition(settings, tables));
      tables.push(t);
    }
    const rowId = stableId(unit.id + m.title + m.quote);
    if (t.rows.some((r: any) => r.id === rowId)) continue;
    if (t.rows.length >= 500)
      throw Error(
        "Материалы книги достигли 500 строк. Сохраните отчёт и освободите место.",
      );
    t.rows.push({
      id: rowId,
      eventId: "",
      locationId: "",
      cells: {
        title: unit.title + " · " + m.title,
        body: m.text,
        section: rowId,
      },
      source: source(m.quote),
    });
    counts.materialsCreated++;
  }
  for (const extracted of extraction.tables) {
    const id = stableId(extracted.title + JSON.stringify(extracted.columns));
    let t = tables.find((t) => t.id === id);
    if (!t) {
      ensureCapacity();
      t = table(extracted.title, extracted.columns, [], id, tables.length);
      Object.assign(t, extractedTablePosition(settings, tables));
      tables.push(t);
      counts.tablesCreated++;
    }
    for (const row of extracted.rows) {
      const rowId = stableId(
        unit.id + extracted.title + row.quote + JSON.stringify(row.cells),
      );
      if (t.rows.some((r: any) => r.id === rowId)) continue;
      if (t.rows.length >= 500)
        throw Error(
          "Таблица «" +
            t.title +
            "» достигла 500 строк. Освободите место и повторите заполнение.",
        );
      t.rows.push({
        id: rowId,
        eventId: "",
        locationId: "",
        cells: Object.fromEntries(row.cells.map((v, j) => ["c" + j, v])),
        source: source(row.quote),
      });
    }
  }
  await tx.project.update({
    where: { id: rootId },
    data: {
      settings: {
        ...settings,
        worldTables: tables,
      } as Prisma.InputJsonValue,
    },
  });
  return counts;
}
