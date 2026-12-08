import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { universeProjectId } from "./universe.js";
import { getProjectAccess } from "./access.js";
import { obj, writeBookExtraction } from "./bookExtractionApply.js";
import {
  BOOK_EXTRACT_PURPOSE,
  bookExtractionSchema,
} from "./ai/bookExtract.js";
import {
  LayerConflict,
  clean,
  journal,
  transform,
  assertProjection,
  assertLayerChanges,
  type LayerSnapshot,
  type LayerChange,
} from "./aiLayerJournal.js";
import { reportInvariantFailure } from "./invariantFailure.js";
export { LayerConflict };
export type AiLayer = {
  version: 1;
  revision: number;
  state: "draft" | "applied" | "reverted" | "discarded";
  name: string;
  createdAt: string;
  updatedAt: string;
  changes: LayerChange[];
  counts: Record<string, number>;
  history: Array<{ action: string; at: string; userId: string }>;
};
const asJson = (v: unknown) =>
  JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;
export class LayerHttpError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export async function layerSnapshot(
  tx: Prisma.TransactionClient,
  rootId: string,
): Promise<LayerSnapshot> {
  const [characters, events, root] = await Promise.all([
    tx.character.findMany({
      where: { projectId: rootId },
      orderBy: { id: "asc" },
    }),
    tx.timelineEvent.findMany({
      where: { projectId: rootId },
      orderBy: { id: "asc" },
      include: { characters: { orderBy: { characterId: "asc" } } },
    }),
    tx.project.findUniqueOrThrow({
      where: { id: rootId },
      select: { settings: true },
    }),
  ]);
  const withoutDbStamps = ({
    createdAt,
    updatedAt,
    ...data
  }: Record<string, any>) => data;
  return clean({
    characters: characters.map(withoutDbStamps),
    events: events.map(({ characters, ...event }) => ({
      ...withoutDbStamps(event),
      characters: characters.map(withoutDbStamps),
    })),
    tables: Array.isArray(obj(root.settings).worldTables)
      ? obj(root.settings).worldTables
      : [],
  });
}
function layerOf(result: Record<string, any>): AiLayer | null {
  const layer = result.aiLayer;
  if (!layer) return null;
  if (
    layer.version !== 1 ||
    !Number.isInteger(layer.revision) ||
    !Array.isArray(layer.changes) ||
    !Array.isArray(layer.history) ||
    !["draft", "applied", "reverted", "discarded"].includes(layer.state)
  )
    throw Error("AI_LAYER_JOURNAL_INVALID");
  assertLayerChanges(layer.changes);
  return layer;
}
function draft(
  job: { request: unknown; result: unknown },
  userId: string,
  name: string,
): AiLayer {
  const extraction = bookExtractionSchema.parse(obj(job.result).extraction),
    at = new Date().toISOString();
  return {
    version: 1,
    revision: 0,
    state: "draft",
    name,
    createdAt: at,
    updatedAt: at,
    changes: [],
    counts: {
      characters: extraction.characters.length,
      events: extraction.events.length,
      materials: extraction.materials.length,
      tables: extraction.tables.length,
    },
    history: [{ action: "prepare", at, userId }],
  };
}
async function locked<T>(
  jobId: string,
  fn: (tx: Prisma.TransactionClient, job: any, rootId: string) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++)
    try {
      return await prisma.$transaction(
        async (tx) => {
          // Every layer mutation takes the same universe -> job lock order.
          const seed = await tx.aiJob.findUnique({ where: { id: jobId } });
          if (
            !seed ||
            seed.status !== "done" ||
            obj(seed.request).purpose !== BOOK_EXTRACT_PURPOSE
          )
            throw new LayerHttpError(
              404,
              "AI_LAYER_NOT_FOUND",
              "Готовая обработка не найдена",
            );
          const rootId = await universeProjectId(seed.projectId);
          await tx.$queryRaw`SELECT id FROM projects WHERE id=${rootId} FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM ai_jobs WHERE id=${jobId} FOR UPDATE`;
          const job = await tx.aiJob.findUniqueOrThrow({
            where: { id: jobId },
          });
          if (job.status !== "done")
            throw new LayerHttpError(
              409,
              "AI_LAYER_NOT_READY",
              "Обработка ещё не завершена",
            );
          // Prisma query extensions keep the transaction API but expose a narrower generated type.
          return fn(tx as unknown as Prisma.TransactionClient, job, rootId);
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          timeout: 20000,
        },
      );
    } catch (e) {
      const retryable =
        e instanceof Prisma.PrismaClientKnownRequestError &&
        (e.code === "P2034" ||
          (e.code === "P2010" &&
            ["40001", "40P01"].includes(String(e.meta?.code))));
      if (retryable && attempt < 2) continue;
      if (retryable)
        throw new LayerHttpError(
          409,
          "AI_LAYER_BUSY",
          "Другой запрос изменяет этот слой. Повторите действие.",
        );
      throw e;
    }
}
export async function prepareBookExtractionLayer(
  userId: string,
  jobId: string,
) {
  return locked(jobId, async (tx, job) => {
    if (job.userId !== userId)
      throw new LayerHttpError(404, "AI_LAYER_NOT_FOUND", "Отчёт не найден");
    const result = obj(job.result),
      existing = layerOf(result);
    if (existing) return existing;
    if (result.applied)
      throw new LayerHttpError(
        409,
        "AI_LAYER_LEGACY",
        "Этот результат применён до появления слоёв. Исходные значения не записаны, безопасная отмена недоступна.",
      );
    const chapter = await tx.chapter.findUnique({
      where: { id: String(obj(job.request).sourceChapterId) },
      select: { title: true },
    });
    const layer = draft(job, userId, chapter?.title ?? "Обработка книги");
    await tx.aiJob.update({
      where: { id: jobId },
      data: { result: asJson({ ...result, aiLayer: layer, applyError: null }) },
    });
    return layer;
  });
}
const quoteId = (s: string) => '"' + s.replaceAll('"', '""') + '"';
async function guardForeignKeys(
  tx: Prisma.TransactionClient,
  table: "characters" | "timeline_events",
  ids: string[],
  ignore: string[] = [],
) {
  if (!ids.length) return;
  const keys = await tx.$queryRaw<
    Array<{ schema: string; table: string; column: string }>
  >`
 SELECT n.nspname AS schema,t.relname AS table,a.attname AS column
 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
 JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
 WHERE c.contype='f' AND c.confrelid=to_regclass(${table}) AND cardinality(c.conkey)=1`;
  for (const k of keys) {
    if (ignore.includes(k.table)) continue;
    const found = await tx.$queryRawUnsafe<any[]>(
      `SELECT ${quoteId(k.column)} FROM ${quoteId(k.schema)}.${quoteId(k.table)} WHERE ${quoteId(k.column)} = ANY($1::text[]) LIMIT 1`,
      ids,
    );
    if (found.length)
      throw new LayerConflict(
        [
          {
            label:
              table === "characters"
                ? "Персонаж используется в других разделах"
                : "Событие используется в других разделах",
          },
        ],
        "На созданные ИИ записи ссылаются другие материалы. Отмена остановлена, ссылки сохранены.",
      );
  }
}
async function guardDocumentLinks(
  tx: Prisma.TransactionClient,
  rootId: string,
  removed: string[],
  next: LayerSnapshot,
  settings: Record<string, any>,
) {
  if (!removed.length) return;
  const texts = await tx.chapter.findMany({
    where: { project: { OR: [{ id: rootId }, { universeId: rootId }] } },
    select: { content: true },
  });
  const serial = JSON.stringify({
    ...settings,
    worldTables: next.tables.map((t) => ({
      ...t,
      richDocument: undefined,
      richSource: undefined,
    })),
  });
  if (
    removed.some(
      (id) =>
        serial.includes(id) ||
        texts.some((t) => JSON.stringify(t.content).includes(id)),
    )
  )
    throw new LayerConflict(
      [{ label: "Ссылка в рукописи или настройках мира" }],
      "Созданные записи уже используются в рукописи или материалах мира. Отмена остановлена, ссылки сохранены.",
    );
  const mentions = await tx.sceneMention.findFirst({
    where: { entityId: { in: removed } },
    select: { sceneId: true },
  });
  if (mentions)
    throw new LayerConflict(
      [{ label: "Выписка в рукописи" }],
      "На записи слоя есть выписки в рукописи. Отмена остановлена, ссылки сохранены.",
    );
}
async function persistJournal(
  tx: Prisma.TransactionClient,
  rootId: string,
  changes: LayerChange[],
  direction: "apply" | "revert",
  next: LayerSnapshot,
  settings: Record<string, any>,
) {
  const ordered = direction === "apply" ? changes : [...changes].reverse();
  const removedEvents = changes
    .filter(
      (c) =>
        c.kind === "event" &&
        (direction === "apply" ? c.after : c.before) === null,
    )
    .map((c) => c.id);
  await guardDocumentLinks(
    tx,
    rootId,
    changes
      .filter((c) => (direction === "apply" ? c.after : c.before) === null)
      .map((c) => c.id),
    next,
    settings,
  );
  await guardForeignKeys(tx, "timeline_events", removedEvents, [
    "event_characters",
  ]);
  for (const c of ordered) {
    if (c.kind === "table" || c.kind === "row") continue;
    const target = (
      c.kind === "character" ? next.characters : next.events
    ).find((v) => v.id === c.id);
    if (!target) {
      if (c.kind === "character")
        await guardForeignKeys(tx, "characters", [c.id]);
      if (c.kind === "character")
        await tx.character.delete({ where: { id: c.id } });
      else await tx.timelineEvent.delete({ where: { id: c.id } });
    } else if ((direction === "apply" ? c.before : c.after) === null) {
      if (c.kind === "character")
        await tx.character.create({ data: target as any });
      else {
        const { characters, ...data } = target;
        await tx.timelineEvent.create({
          data: {
            ...data,
            characters: {
              create: (characters ?? []).map(({ eventId, ...r }: any) => r),
            },
          } as any,
        });
      }
    } else {
      const keys = [...new Set(c.fields.map((f) => f.path[0]!))],
        data = Object.fromEntries(
          keys.map((k) => [
            k,
            k === "metadata" ? (target[k] ?? {}) : (target[k] ?? null),
          ]),
        );
      if (c.kind === "character")
        await tx.character.update({ where: { id: c.id }, data: data as any });
      else
        await tx.timelineEvent.update({
          where: { id: c.id },
          data: data as any,
        });
    }
  }
  await tx.project.update({
    where: { id: rootId },
    data: { settings: asJson({ ...settings, worldTables: next.tables }) },
  });
}
export async function mutateAiLayer(
  userId: string,
  projectId: string,
  jobId: string,
  action: "apply" | "revert" | "discard",
  revision: number,
) {
  const role = await getProjectAccess(projectId, userId);
  if (!role || role === "viewer")
    throw new LayerHttpError(
      403,
      "AI_LAYER_FORBIDDEN",
      "Нет права изменять слои",
    );
  const seed = await prisma.aiJob.findFirst({
    where: { id: jobId, projectId },
  });
  if (!seed)
    throw new LayerHttpError(404, "AI_LAYER_NOT_FOUND", "Слой не найден");
  try {
    return await locked(jobId, async (tx, job, rootId) => {
      const result = obj(job.result);
      let layer = layerOf(result);
      if (!layer) {
        if (result.applied)
          throw new LayerHttpError(
            409,
            "AI_LAYER_LEGACY",
            "У старого результата нет журнала исходных значений. Отмена недоступна.",
          );
        const chapter = await tx.chapter.findUnique({
          where: { id: String(obj(job.request).sourceChapterId) },
        });
        layer = draft(job, userId, chapter?.title ?? "Обработка книги");
      }
      const desired =
        action === "apply"
          ? "applied"
          : action === "revert"
            ? "reverted"
            : "discarded";
      if (layer.state === desired) return layer; // Retrying the same action never writes twice.
      if (layer.revision !== revision)
        throw new LayerHttpError(
          409,
          "AI_LAYER_STALE",
          "Слой изменён в другом окне. Обновите список.",
        );
      if (action === "revert" && layer.state !== "applied")
        throw new LayerHttpError(
          409,
          "AI_LAYER_NOT_APPLIED",
          "Этот слой ещё не применён",
        );
      if (action === "discard" && layer.state === "applied")
        throw new LayerHttpError(
          409,
          "AI_LAYER_NOT_REVERTED",
          "Сначала отмените применённый слой",
        );
      if (action === "apply" && layer.changes.length === 0) {
        const latest = await tx.aiJob.findFirst({
          where: {
            projectId: job.projectId,
            status: "done",
            kind: "text",
            result: { path: ["qualityVersion"], equals: 4 },
            AND: [
              { request: { path: ["purpose"], equals: "book-extract" } },
              {
                request: {
                  path: ["sourceChapterId"],
                  equals: obj(job.request).sourceChapterId,
                },
              },
              {
                request: {
                  path: ["context"],
                  equals: obj(job.request).context,
                },
              },
            ],
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, createdAt: true },
        });
        if (
          latest &&
          latest.id !== job.id &&
          (latest.createdAt > job.createdAt ||
            (+latest.createdAt === +job.createdAt && latest.id > job.id))
        )
          throw new LayerHttpError(
            409,
            "AI_LAYER_SUPERSEDED",
            "Есть более свежий результат этой главы. Старый черновик доступен для просмотра; примените новую обработку.",
          );
      }
      if (action !== "discard") {
        const before = await layerSnapshot(tx, rootId),
          root = await tx.project.findUniqueOrThrow({
            where: { id: rootId },
            select: { settings: true },
          }),
          settings = obj(root.settings);
        if (
          action === "apply" &&
          layer.changes.length === 0 &&
          layer.state !== "reverted"
        ) {
          let counts;
          try {
            counts = await writeBookExtraction(tx, job, rootId);
          } catch (error) {
            if (
              error instanceof Error &&
              /Текст главы изменился|Исходная глава удалена|40 таблиц|500 строк|BOOK_EXTRACTION_RECHECK_REQUIRED/.test(
                error.message,
              )
            )
              throw new LayerHttpError(
                409,
                "AI_LAYER_SOURCE_CONFLICT",
                error.message,
              );
            throw error;
          }
          const after = await layerSnapshot(tx, rootId),
            changes = journal(before, after);
          assertProjection(transform(before, changes, "apply"), after);
          layer = { ...layer, changes, counts };
        } else {
          const next = transform(before, layer.changes, action);
          await persistJournal(
            tx,
            rootId,
            layer.changes,
            action,
            next,
            settings,
          );
          assertProjection(next, await layerSnapshot(tx, rootId));
        }
      }
      const at = new Date().toISOString();
      layer = {
        ...layer,
        revision: layer.revision + 1,
        state: desired,
        updatedAt: at,
        history: [...layer.history, { action, at, userId }],
      };
      await tx.aiJob.update({
        where: { id: jobId },
        data: {
          result: asJson({
            ...result,
            aiLayer: layer,
            applied: desired === "applied" ? layer.counts : null,
            applyError: null,
          }),
        },
      });
      return layer;
    });
  } catch (error) {
    if (
      error instanceof Error &&
      /^(?:BOOK_IDENTITY_|BOOK_ALIAS_|BOOK_PARTICIPANT_|BOOK_STATE_|BOOK_SOURCE_|BOOK_CHARACTER_)/.test(
        error.message,
      )
    ) {
      const { reportBookProcessingFailure } =
        await import("./bookProcessingFailure.js");
      await reportBookProcessingFailure(
        userId,
        projectId,
        jobId,
        error.message.split(":")[0]!,
        error,
      );
    }
    if (error instanceof Error && error.message === "AI_LAYER_JOURNAL_INVALID")
      await reportInvariantFailure(
        userId,
        "AI_LAYER_JOURNAL_INVALID",
        jobId,
        error,
      );
    throw error;
  }
}
