import { assertImportedImageReady } from "../lib/importImageReady.js";
import { createHash } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { getProjectAccess } from "../lib/access.js";
import { assertBookQuota } from "../lib/bookQuota.js";
import { settingsRecord } from "../lib/universe.js";
import { serviceAccess } from "../lib/serviceSubscriptions.js";
import { getTier, MB } from "../lib/tiers.js";
import { storageSql } from "./account.js";
import { countPlainText } from "../lib/plainText.js";
import { putPublicObject, removePublicObject } from "../lib/r2.js";
import { parseImportFile } from "../lib/manuscriptImportWorker.js";
import {
  IMPORT_FILE_LIMIT,
  importError,
  importText,
  selectedImportUnits,
  type ImportNode,
} from "../lib/manuscriptImport.js";
const fileInput = z.object({
  filename: z.string().min(1).max(250),
  base64: z
    .string()
    .min(1)
    .max(Math.ceil((IMPORT_FILE_LIMIT * 4) / 3) + 8),
  unitId: z.string().max(100).optional(),
});
const commitInput = fileInput.extend({
  sha256: z.string().regex(/^[a-f\d]{64}$/),
  requestId: z.string().uuid(),
  mode: z.enum(["book", "chapters", "scene", "content"]),
  action: z.enum(["append", "replace"]).default("append"),
  version: z.string().optional(),
  parentId: z.string().optional(),
  title: z.string().trim().min(1).max(200),
  structure: z.enum(["chapters", "chapters-scenes"]).default("chapters-scenes"),
  split: z.boolean().default(true),
  selected: z.array(z.string().max(30)).max(1000).min(1).optional(),
  outline: z
    .array(
      z.object({
        key: z.string().max(30),
        title: z.string().trim().min(1).max(300),
        kind: z.enum(["chapter", "scene", "heading"]),
      }),
    )
    .max(1000)
    .optional(),
});
const dataFile = (input: z.infer<typeof fileInput>) => {
  if (!/^[A-Za-z\d+/]*={0,2}$/.test(input.base64))
    throw importError("Не удалось прочитать байты файла.");
  const bytes = Buffer.from(input.base64, "base64");
  if (bytes.length > IMPORT_FILE_LIMIT)
    throw importError("Максимальный размер файла — 20 МБ.");
  return bytes;
};
const json = (value: unknown) => value as Prisma.InputJsonValue;
// Check the actual transaction state, including safety revisions, JSONB sizes,
// image URLs, cover settings and append duplication. The early estimate only
// avoids unnecessary uploads; it cannot replace this commit invariant.
async function assertImportStorage(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  ownerId: string,
  limitMb: number | null,
) {
  if (limitMb == null) return;
  const [usage, files] = await Promise.all([
    tx.$queryRaw<Array<{ total: bigint | number }>>(storageSql(ownerId)),
    tx.storedFile.aggregate({
      where: { userId: ownerId },
      _sum: { sizeBytes: true },
    }),
  ]);
  if (Number(usage[0]?.total ?? 0) + (files._sum.sizeBytes ?? 0) > limitMb * MB)
    throw importError(
      "Недостаточно места тарифа с учётом текста и копии перед импортом.",
      "STORAGE_LIMIT_REACHED",
      403,
    );
}
export const manuscriptImportRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("onRequest", async (req) => app.requireAuth(req));
  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/manuscript-import/preview",
    {
      bodyLimit: 29 * MB,
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const role = await getProjectAccess(req.params.projectId, req.user!.id);
      if (!role) return reply.code(404).send({ error: "Проект не найден." });
      if (role === "viewer")
        return reply
          .code(403)
          .send({ error: "Для импорта нужен доступ к редактированию." });
      const input = fileInput.parse(req.body),
        plan = await parseImportFile(dataFile(input), input.filename);
      let version: string | undefined;
      if (input.unitId) {
        const c = await prisma.chapter.findFirst({
          where: { id: input.unitId, projectId: req.params.projectId },
          select: { updatedAt: true },
        });
        if (!c)
          return reply
            .code(404)
            .send({ error: "Глава или сцена не найдена в этой книге." });
        version = c.updatedAt.toISOString();
      }
      reply.header("Cache-Control", "private, no-store");
      return {
        ...plan,
        cover: undefined,
        units: plan.units.map((u) => ({
          key: u.key,
          title: u.title,
          kind: u.kind,
          characters: importText(u.content).length,
          preview: importText(u.content).slice(0, 600),
        })),
        version,
      };
    },
  );
  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/manuscript-import/commit",
    {
      bodyLimit: 29 * MB,
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const userId = req.user!.id,
        contextId = req.params.projectId,
        role = await getProjectAccess(contextId, userId);
      if (!role) return reply.code(404).send({ error: "Проект не найден." });
      if (role === "viewer")
        return reply
          .code(403)
          .send({ error: "Для импорта нужен доступ к редактированию." });
      const input = commitInput.parse(req.body);
      if (input.mode === "book" && role !== "owner")
        return reply
          .code(403)
          .send({ error: "Книгу может добавить владелец вселенной." });
      const bytes = dataFile(input),
        sha = createHash("sha256").update(bytes).digest("hex");
      if (sha !== input.sha256)
        throw importError(
          "Файл изменился после предпросмотра. Выберите его заново.",
          "MANUSCRIPT_IMPORT_CHANGED",
          409,
        );
      const receipt =
          "mi_" +
          createHash("sha256")
            .update(userId + ":" + input.requestId)
            .digest("hex"),
        signature =
          "import:" +
          createHash("sha256")
            .update(
              JSON.stringify({
                contextId,
                ...input,
                base64: undefined,
                filename: undefined,
              }),
            )
            .digest("hex");
      const prior = await prisma.exportJob.findUnique({
        where: { id: receipt },
      });
      if (prior && prior.format !== signature)
        throw importError(
          "Этот запрос импорта уже использован для другого действия.",
          "MANUSCRIPT_IMPORT_REPLAY",
          409,
        );
      const plan = prior ? null : await parseImportFile(bytes, input.filename),
        uploaded: string[] = [];
      try {
        const result = await prisma.$transaction(
          async (tx) => {
            const source = await tx.project.findFirst({
              where: { id: contextId, deletedAt: null },
              select: {
                id: true,
                ownerId: true,
                universeId: true,
                settings: true,
              },
            });
            if (!source)
              throw importError("Проект не найден.", "NOT_FOUND", 404);
            await tx.$queryRaw`SELECT id FROM users WHERE id=${source.ownerId} FOR UPDATE`;
            await tx.$queryRaw`SELECT id FROM projects WHERE id=${source.id} FOR UPDATE`;
            const replay = await tx.exportJob.findUnique({
              where: { id: receipt },
            });
            if (replay) {
              if (replay.format !== signature)
                throw importError(
                  "Повтор запроса с другими параметрами.",
                  "MANUSCRIPT_IMPORT_REPLAY",
                  409,
                );
              const firstId = replay.resultUrl?.split("/").at(-1);
              return {
                bookId: replay.projectId,
                firstId,
                url: replay.resultUrl,
                replayed: true,
              };
            }
            if (!plan) throw importError("Повторите предпросмотр.");
            const structure =
              input.mode === "book"
                ? input.structure
                : settingsRecord(source.settings).structure === "chapters"
                  ? "chapters"
                  : "chapters-scenes";
            if (
              input.mode === "scene" &&
              (structure === "chapters" || !input.parentId)
            )
              throw importError(
                "Сцену можно добавить только в главу книги со сценами.",
              );
            const unit =
              input.mode === "content"
                ? await tx.chapter.findFirst({
                    where: { id: input.unitId ?? "", projectId: source.id },
                  })
                : null;
            if (input.mode === "content" && !unit)
              throw importError(
                "Глава или сцена не найдена.",
                "NOT_FOUND",
                404,
              );
            if (unit && unit.updatedAt.toISOString() !== input.version)
              throw importError(
                "Текст изменился после предпросмотра. Обновите файл импорта, чтобы не потерять последние правки.",
                "MANUSCRIPT_IMPORT_CONFLICT",
                409,
              );
            if (
              input.mode === "scene" &&
              !(await tx.chapter.findFirst({
                where: {
                  id: input.parentId,
                  projectId: source.id,
                  kind: "chapter",
                },
              }))
            )
              throw importError(
                "Глава не принадлежит этой книге.",
                "NOT_FOUND",
                404,
              );
            if (input.mode === "book")
              await assertBookQuota(tx, source.ownerId);
            if (input.outline) {
              const overrides = new Map(input.outline.map((u) => [u.key, u]));
              if (
                input.outline.some(
                  (u) => !plan.units.some((p) => p.key === u.key),
                )
              )
                throw importError("В структуре есть неизвестный раздел.");
              const rebuilt: typeof plan.units = [];
              for (const original of plan.units.filter(
                (u) => !input.selected || input.selected.includes(u.key),
              )) {
                const change = overrides.get(original.key);
                const item = {
                  ...original,
                  title: change?.title ?? original.title,
                };
                if (change?.kind === "heading" && rebuilt.length) {
                  if (input.selected && !input.selected.includes(original.key))
                    continue;
                  rebuilt.at(-1)!.content.content!.push(
                    {
                      type: "heading",
                      attrs: { level: 2 },
                      content: [{ type: "text", text: item.title }],
                    },
                    ...(item.content.content ?? []),
                  );
                } else
                  rebuilt.push({
                    ...item,
                    kind: change?.kind === "scene" ? "scene" : "chapter",
                  });
              }
              plan.units = rebuilt;
            }
            const units = selectedImportUnits(plan, {
              split:
                (input.mode === "book" || input.mode === "chapters") &&
                input.split,
              structure,
              selected: input.selected,
            });
            const { plan: subscription } = await serviceAccess(
                tx,
                source.ownerId,
              ),
              tier = getTier(subscription);
            const [usage, files] = await Promise.all([
              tx.$queryRaw<Array<{ total: bigint | number }>>(
                storageSql(source.ownerId),
              ),
              tx.storedFile.aggregate({
                where: { userId: source.ownerId },
                _sum: { sizeBytes: true },
              }),
            ]);
            const uniqueImages = new Map<string, Buffer>();
            const gather = (n: ImportNode) => {
              if (n.type === "image") {
                const value = String(n.attrs?.src ?? "");
                if (value.startsWith("data:image/"))
                  uniqueImages.set(
                    value,
                    Buffer.from(value.split(",")[1]!, "base64"),
                  );
              }
              for (const c of n.content ?? []) gather(c);
            };
            units.forEach((u) => gather(u.content));
            if (input.mode === "book" && plan.cover)
              uniqueImages.set(
                plan.cover,
                Buffer.from(plan.cover.split(",")[1]!, "base64"),
              );
            const imageBytes = [...uniqueImages.values()].reduce(
                (s, b) => s + b.length,
                0,
              ),
              textBytes = units.reduce(
                (s, u) =>
                  s +
                  Buffer.byteLength(
                    JSON.stringify(u.content, (key, value) =>
                      key === "src" &&
                      typeof value === "string" &&
                      value.startsWith("data:image/")
                        ? "/imported/image.png"
                        : value,
                    ),
                  ),
                0,
              );
            if (
              tier.storageLimitMb != null &&
              Number(usage[0]?.total ?? 0) +
                (files._sum.sizeBytes ?? 0) +
                imageBytes +
                textBytes >
                tier.storageLimitMb * MB
            )
              throw importError(
                "Недостаточно места тарифа для импортируемого документа.",
                "STORAGE_LIMIT_REACHED",
                403,
              );
            let targetId = source.id;
            if (input.mode === "book") {
              const book = await tx.project.create({
                data: {
                  ownerId: source.ownerId,
                  universeId: source.universeId ?? source.id,
                  name: input.title,
                  settings: { structure },
                },
              });
              targetId = book.id;
            }
            const pictures = new Map<string, string>();
            let index = 0;
            for (const [src, body] of uniqueImages) {
              const stored = await putPublicObject({
                userId: source.ownerId,
                projectId: targetId,
                kind: "other",
                filename: `${input.requestId}-${index++}.png`,
                contentType: "image/png",
                body,
              });
              uploaded.push(stored.key);
              await assertImportedImageReady(stored.publicUrl);
              pictures.set(src, stored.publicUrl);
              await tx.storedFile.create({
                data: {
                  userId: source.ownerId,
                  projectId: targetId,
                  key: stored.key,
                  sizeBytes: body.length,
                  kind: "other",
                },
              });
            }
            const replace = (n: ImportNode) => {
              if (n.type === "image" && pictures.has(String(n.attrs?.src)))
                n.attrs = {
                  ...n.attrs,
                  src: pictures.get(String(n.attrs?.src))!,
                };
              for (const c of n.content ?? []) replace(c);
            };
            units.forEach((u) => replace(u.content));
            const metadata = {
              receiptId: receipt,
              filename: input.filename,
              sha256: sha,
              at: new Date().toISOString(),
            };
            let firstId: string | undefined;
            const chapterIds: string[] = [];
            if (unit) {
              await tx.chapterRevision.create({
                data: {
                  chapterId: unit.id,
                  authorId: userId,
                  label: "До импорта: " + input.filename,
                  content: json(unit.content),
                  wordCount: unit.wordCount,
                },
              });
              const incoming = units[0]!.content;
              const existing = unit.content as unknown as ImportNode;
              const content =
                input.action === "replace"
                  ? incoming
                  : {
                      type: "doc",
                      content: [
                        ...(Array.isArray(existing?.content)
                          ? existing.content
                          : []),
                        ...(incoming.content ?? []),
                      ],
                    };
              const count = countPlainText(content);
              const updated = await tx.chapter.updateMany({
                where: { id: unit.id, updatedAt: unit.updatedAt },
                data: {
                  content: json(content),
                  wordCount: count.words,
                  charCount: count.chars,
                  metadata: json({
                    ...settingsRecord(unit.metadata),
                    manuscriptImport: metadata,
                  }),
                },
              });
              if (updated.count !== 1)
                throw importError(
                  "Текст изменился во время импорта. Повторите предпросмотр.",
                  "MANUSCRIPT_IMPORT_CONFLICT",
                  409,
                );
              firstId = unit.id;
              chapterIds.push(unit.id);
            } else {
              const max = await tx.chapter.aggregate({
                where: {
                  projectId: targetId,
                  parentId: input.mode === "scene" ? input.parentId : null,
                },
                _max: { orderIndex: true },
              });
              let order = (max._max.orderIndex ?? 0) + 1,
                parent: string | null = null,
                sceneOrder = 1;
              for (const u of units) {
                const kind = input.mode === "scene" ? "scene" : u.kind;
                if (kind === "chapter") {
                  parent = null;
                  sceneOrder = 1;
                }
                const counts = countPlainText(u.content);
                const made: { id: string } = await tx.chapter.create({
                  data: {
                    projectId: targetId,
                    kind,
                    parentId:
                      input.mode === "scene"
                        ? input.parentId
                        : kind === "scene"
                          ? parent
                          : null,
                    title: units.length === 1 ? input.title : u.title,
                    content: json(u.content),
                    wordCount: counts.words,
                    charCount: counts.chars,
                    orderIndex:
                      kind === "scene" && input.mode !== "scene"
                        ? sceneOrder++
                        : order++,
                    stage: "new",
                    metadata: json({ manuscriptImport: metadata }),
                  },
                });
                if (kind === "chapter") parent = made.id;
                firstId ??= made.id;
                chapterIds.push(made.id);
              }
            }
            if (input.mode === "book" && plan.cover && pictures.has(plan.cover))
              await tx.project.update({
                where: { id: targetId },
                data: {
                  settings: json({
                    structure,
                    cover: pictures.get(plan.cover),
                  }),
                },
              });
            await assertImportStorage(tx, source.ownerId, tier.storageLimitMb);
            const url = `/projects/${targetId}/manuscript/${firstId}`;
            await tx.exportJob.create({
              data: {
                id: receipt,
                projectId: targetId,
                format: signature,
                status: "done",
                resultUrl: url,
              },
            });
            if (!firstId || !chapterIds.length)
              throw importError(
                "Импорт не создал ни одного раздела.",
                "MANUSCRIPT_IMPORT_INTEGRITY",
                500,
              );
            return {
              bookId: targetId,
              firstId,
              chapterIds,
              url,
              replayed: false,
            };
          },
          { timeout: 60000, maxWait: 10000 },
        );
        reply.header("Cache-Control", "private, no-store");
        return reply.code(result.replayed ? 200 : 201).send(result);
      } catch (error) {
        const cleanup = await Promise.allSettled(
          uploaded.map(removePublicObject),
        );
        if (cleanup.some((r) => r.status === "rejected")) {
          req.log.fatal(
            {
              code: "MANUSCRIPT_IMPORT_CLEANUP_FAILED",
              userId,
              contextId,
              receipt,
              uploaded,
            },
            "Не удалось убрать файлы неуспешного импорта",
          );
          await prisma.appErrorReport
            .create({
              data: {
                userId,
                page: `/projects/${contextId}`,
                message: JSON.stringify({
                  code: "MANUSCRIPT_IMPORT_CLEANUP_FAILED",
                  severity: "critical",
                  receipt,
                  keys: uploaded,
                }),
              },
            })
            .catch(() => {});
        }
        if (!(error as any).statusCode || (error as any).statusCode >= 500) {
          req.log.fatal(
            {
              code: "MANUSCRIPT_IMPORT_FAILED",
              userId,
              contextId,
              receipt,
              err: error,
            },
            "Ошибка импорта рукописи",
          );
          await prisma.appErrorReport
            .create({
              data: {
                userId,
                page: `/projects/${contextId}`,
                message: JSON.stringify({
                  code: "MANUSCRIPT_IMPORT_FAILED",
                  severity: "critical",
                  receipt,
                }),
              },
            })
            .catch(() => {});
        }
        throw error;
      }
    },
  );
  app.get<{ Params: { projectId: string; unitId: string } }>(
    "/api/projects/:projectId/manuscript-import/backups/:unitId",
    async (req, reply) => {
      const role = await getProjectAccess(req.params.projectId, req.user!.id);
      if (!role) return reply.code(404).send({ error: "Книга не найдена." });
      if (role === "viewer")
        return reply
          .code(403)
          .send({ error: "Нужен доступ к редактированию." });
      const unit = await prisma.chapter.findFirst({
        where: { id: req.params.unitId, projectId: req.params.projectId },
        select: { id: true, updatedAt: true },
      });
      if (!unit) return reply.code(404).send({ error: "Раздел не найден." });
      const backups = await prisma.chapterRevision.findMany({
        where: { chapterId: unit.id, label: { startsWith: "До импорта: " } },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: { id: true, label: true, wordCount: true, createdAt: true },
      });
      reply.header("Cache-Control", "private, no-store");
      return { version: unit.updatedAt.toISOString(), backups };
    },
  );
  app.post<{ Params: { projectId: string; unitId: string } }>(
    "/api/projects/:projectId/manuscript-import/backups/:unitId/restore",
    async (req, reply) => {
      const role = await getProjectAccess(req.params.projectId, req.user!.id);
      if (!role) return reply.code(404).send({ error: "Книга не найдена." });
      if (role === "viewer")
        return reply
          .code(403)
          .send({ error: "Нужен доступ к редактированию." });
      const input = z
        .object({
          revisionId: z.string().min(1).max(100),
          version: z.string().datetime(),
        })
        .parse(req.body);
      const result = await prisma.$transaction(async (tx) => {
        const project = await tx.project.findFirst({
          where: { id: req.params.projectId, deletedAt: null },
          select: { ownerId: true },
        });
        if (!project) throw importError("Книга не найдена.", "NOT_FOUND", 404);
        await tx.$queryRaw`SELECT id FROM users WHERE id=${project.ownerId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM projects WHERE id=${req.params.projectId} FOR UPDATE`;
        const tier = getTier((await serviceAccess(tx, project.ownerId)).plan);
        const unit = await tx.chapter.findFirst({
          where: { id: req.params.unitId, projectId: req.params.projectId },
        });
        if (!unit) throw importError("Раздел не найден.", "NOT_FOUND", 404);
        if (unit.updatedAt.toISOString() !== input.version)
          throw importError(
            "Текст изменился. Откройте список копий заново.",
            "MANUSCRIPT_IMPORT_CONFLICT",
            409,
          );
        const backup = await tx.chapterRevision.findFirst({
          where: {
            id: input.revisionId,
            chapterId: unit.id,
            label: { startsWith: "До импорта: " },
          },
        });
        if (!backup)
          throw importError("Копия импорта не найдена.", "NOT_FOUND", 404);
        await tx.chapterRevision.create({
          data: {
            chapterId: unit.id,
            authorId: req.user!.id,
            label: "До импорта: восстановление",
            content: json(unit.content),
            wordCount: unit.wordCount,
          },
        });
        const count = countPlainText(backup.content);
        const saved = await tx.chapter.updateMany({
          where: { id: unit.id, updatedAt: unit.updatedAt },
          data: {
            content: json(backup.content),
            wordCount: count.words,
            charCount: count.chars,
          },
        });
        if (saved.count !== 1)
          throw importError(
            "Текст изменился во время восстановления.",
            "MANUSCRIPT_IMPORT_CONFLICT",
            409,
          );
        await assertImportStorage(tx, project.ownerId, tier.storageLimitMb);
        return {
          bookId: req.params.projectId,
          firstId: unit.id,
          url: `/projects/${req.params.projectId}/manuscript/${unit.id}`,
        };
      });
      return result;
    },
  );
};
