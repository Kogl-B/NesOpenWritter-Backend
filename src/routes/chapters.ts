import { createHash } from 'node:crypto';
import { alertInvariantOperators } from '../lib/invariantFailure.js';
import {chapterTitle} from '../lib/chapterTools.js';
import { settingsRecord, universeProjectId } from '../lib/universe.js';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { Prisma } from '@prisma/client';

import { prisma } from '../lib/prisma.js';
import { assertProjectOwnership, toJson } from '../lib/access.js';
import { tierIncludesRevisionHistory } from '../lib/tiers.js';
import { isTimelineReady } from '../lib/timeline/publication.js';
import { queueAutomaticTimelineAnalysis } from '../lib/timeline/schedule.js';
import { countPlainText } from '../lib/plainText.js';
import { assertScheduledDate, chapterPublishAt, chapterTags } from '../lib/chapterStage.js';
import { chapterIsHidden, hideMetadata, revealMetadata } from '../lib/publish/visibility.js';
import { withdrawChapterRemotes } from '../lib/publish/withdraw.js';
import {
  chapterCreateSchema,
  chapterUpdateSchema,
  chapterContentSchema,
  chapterReorderSchema,
  sceneMentionsReplaceSchema,
  chapterRevisionCreateSchema,
} from '../lib/schemas.js';

type ProjectParam = { projectId: string };

async function chapterEventIsInProject(eventId: string, projectId: string): Promise<boolean> {
  const event = await prisma.timelineEvent.findFirst({
    where: { id: eventId, projectId },
    select: { id: true },
  });
  return event !== null;
}

function queueTimelineAfterSave(req: FastifyRequest<{ Params: ProjectParam }>, chapterId: string) {
  return queueAutomaticTimelineAnalysis({
    userId: req.user!.id,
    projectId: req.params.projectId,
    chapterId,
  }, req.log);
}

const revisionListSelect = {
  id: true,
  chapterId: true,
  label: true,
  wordCount: true,
  createdAt: true,
  author: { select: { id: true, name: true, email: true } },
} as const;

/** История версий смотрит тариф владельца проекта, а не тариф соавтора. */
async function ownerHasRevisionHistory(projectId: string): Promise<boolean> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { owner: { select: { plan: true } } },
  });
  return tierIncludesRevisionHistory(project?.owner.plan);
}

/** FNV-1a: ~1ms на 200KB — дешёвый weak-etag для 304-условных ответов. */
function hashBody(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
function stageFieldsOf(
  input: { stage?: string; publishAt?: string | null; tags?: string[] },
  currentPublishAt: Date | null,
) {
  const publishAt = chapterPublishAt(input.publishAt);
  const resolved = publishAt === undefined ? currentPublishAt : publishAt;
  if (input.stage) assertScheduledDate(input.stage, resolved);
  return {
    ...(input.stage !== undefined && { stage: input.stage }),
    ...(publishAt !== undefined && { publishAt }),
    ...(input.tags !== undefined && { tags: chapterTags(input.tags) ?? [] }),
  };
}

type ChapterParam = { projectId: string; chapterId: string };
type RevisionParam = { projectId: string; chapterId: string; revisionId: string };

async function validateWorldLinks(projectId: string, input: { eventId?: string | null; locationId?: string | null }) {
  if (!input.eventId && !input.locationId) return true;
  const world = await universeProjectId(projectId);
  const [event, location] = await Promise.all([
    input.eventId ? prisma.timelineEvent.findFirst({ where: { id: input.eventId, projectId: world }, select: { id: true } }) : true,
    input.locationId ? prisma.location.findFirst({ where: { id: input.locationId, projectId: world }, select: { id: true } }) : true,
  ]);
  return !!event && !!location;
}

export const chapterRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', async (req) => {
    app.requireAuth(req);
  });

  app.get<{ Params: ProjectParam; Querystring: { format?: string } }>(
    '/api/projects/:projectId/chapters',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      // ?format=rows: постолбцовый ответ без повторяющихся ключей объектов —
      // на дереве из 1000+ глав это −35% raw-размера и быстрее JSON.parse
      // на клиенте. Классический формат остаётся дефолтом (совместимость).
      const asRows = req.query.format === 'rows';
      // Лёгкий список для дерева рукописи: summary/metadata/content тянутся
      // точечно fetchOne (loadSceneContent), иначе список из 1000+ сцен
      // раздувается до полумегабайта. projectId/createdAt не рендерятся
      // нигде (DiffViewer берёт их из полной записи) — их нет в SELECT,
      // но ORDER BY по createdAt остаётся: сортировка по невыбранной
      // колонке легальна и стабильна.
      // $queryRaw вместо findMany: на 1443 строках материализация через
      // Rust-движок Prisma стоит ~50ms против ~3ms raw при том же SQL.
      const chapters = await prisma.$queryRaw<
        Array<{
          id: string; title: string; kind: string;
          parentId: string | null; orderIndex: number; wordCount: number;
          stage: string; publishAt: Date | null; tags: string[]; updatedAt: Date;
        }>
      >(Prisma.sql`
        SELECT id, title, kind, "parentId", "orderIndex",
               "wordCount", stage, "publishAt", tags, "updatedAt"
        FROM chapters
        WHERE "projectId" = ${req.params.projectId}
        ORDER BY "orderIndex" ASC, "createdAt" ASC
      `);
      // ETag/304 (R26): повторные входы в проект не тянут 200+KB дерева, если
      // оно не менялось. Weak-etag от тела ответа; If-None-Match → 304.
      const body = asRows
        ? {
            cols: ['id', 'title', 'kind', 'parentId', 'orderIndex', 'wordCount', 'stage', 'publishAt', 'tags', 'updatedAt'],
            rows: chapters.map((c) => [c.id, c.title, c.kind, c.parentId, c.orderIndex, c.wordCount, c.stage, c.publishAt, c.tags, c.updatedAt]),
          }
        : { chapters };
      const etag = 'W/"' + hashBody(JSON.stringify(body)) + '"';
      if (req.headers['if-none-match'] === etag) {
        reply.status(304).send();
        return;
      }
      reply.header('etag', etag);
      return body;
    },
  );

  app.post<{ Params: ProjectParam }>(
    '/api/projects/:projectId/chapters',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const input = chapterCreateSchema.parse(req.body);
      const book = await prisma.project.findUnique({ where: { id: req.params.projectId }, select: { settings: true } });
      if (!book) return reply.status(404).send({ error: 'Книга не найдена' });
      const flat = settingsRecord(book.settings).structure === 'chapters';
      if (input.kind === 'scene' && (flat || !input.parentId)) {
        return reply.status(400).send({ error: flat ? 'В этой книге текст пишется прямо в главах' : 'Выберите главу для сцены' });
      }
      if (input.parentId) {
        const parent = await prisma.chapter.findFirst({
          where: { id: input.parentId, projectId: req.params.projectId, kind: 'chapter' },
          select: { id: true },
        });
        if (!parent || input.kind !== 'scene') return reply.status(400).send({ error: 'Выберите главу этой книги' });
      }
      if (!(await validateWorldLinks(req.params.projectId, input))) {
        return reply.status(400).send({ error: 'Событие или локация не принадлежат этой вселенной' });
      }
      const withScene = input.kind === 'chapter' && !!input.firstScene && !flat;
      let stageFields;
      try {
        stageFields = stageFieldsOf(input, null);
      } catch (err) {
        return reply.status(400).send({ error: err instanceof Error ? err.message : 'Статус главы не подходит' });
      }
      const chapter = await prisma.$transaction(async tx=>{
        await tx.$queryRaw`SELECT id FROM projects WHERE id=${req.params.projectId} FOR UPDATE`;
        const title=input.autoNumber && input.kind==='chapter' ? chapterTitle(await tx.chapter.findMany({where:{projectId:req.params.projectId,kind:'chapter'},select:{title:true}})) : input.title;
        return tx.chapter.create({
        data: {
          projectId: req.params.projectId,
          parentId: input.parentId ?? null,
          kind: input.kind,
          title,
          summary: input.summary ?? null,
          content: toJson(input.content),
          orderIndex: input.orderIndex ?? 0,
          wordCount: input.wordCount ?? 0,
          charCount: countPlainText(input.content).chars,
          eventId: input.eventId ?? null,
          locationId: input.locationId ?? null,
          metadata: toJson(input.metadata),
          ...stageFields,
          ...(withScene && { children: { create: {
            projectId: req.params.projectId,
            kind: 'scene',
            title: 'Сцена 1',
            orderIndex: 1,
            eventId: input.eventId ?? null,
            locationId: input.locationId ?? null,
          } } }),
        },
        include: { children: true },
      });
      });
      if (input.content && isTimelineReady(chapter.stage)) await queueTimelineAfterSave(req, chapter.id);
      const { children, ...record } = chapter;
      return reply.status(201).send({ chapter: children[0] ? { ...record, firstScene: children[0] } : record });
    },
  );

  app.get<{ Params: ChapterParam }>(
    '/api/projects/:projectId/chapters/:chapterId',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      // Same statement for both text and token. Metadata-only edits do not invalidate text.
      const [chapter] = await prisma.$queryRaw(Prisma.sql`
        SELECT c.*, md5(c.content::text) AS "contentVersion" FROM chapters c
        WHERE c.id = ${req.params.chapterId} AND c."projectId" = ${req.params.projectId}
      `) as Array<Record<string, unknown>>;
      if (!chapter) return reply.status(404).send({ error: 'Chapter not found' });
      return { chapter };
    },
  );

  app.patch<{ Params: ChapterParam }>(
    '/api/projects/:projectId/chapters/:chapterId',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const input = chapterUpdateSchema.parse(req.body);
      if (input.eventId && !await prisma.timelineEvent.findFirst({
        where: { id: input.eventId, projectId: req.params.projectId }, select: { id: true },
      })) {
        return reply.status(400).send({ error: 'Связанный объект не найден в проекте' });
      }
      if (input.locationId && !await prisma.location.findFirst({
        where: { id: input.locationId, projectId: await universeProjectId(req.params.projectId) }, select: { id: true },
      })) {
        return reply.status(400).send({ error: 'Связанный объект не найден в проекте' });
      }
      if (input.parentId && input.parentId === req.params.chapterId) {
        return reply.status(400).send({ error: 'Chapter cannot be its own parent' });
      }
      if (input.parentId) {
        const parent = await prisma.chapter.findFirst({
          where: { id: input.parentId, projectId: req.params.projectId },
          select: { id: true },
        });
        if (!parent) return reply.status(400).send({ error: 'Parent chapter not in project' });
      }
      if (input.eventId && !(await chapterEventIsInProject(input.eventId, await universeProjectId(req.params.projectId)))) {
        return reply.status(400).send({ error: 'Event not in project' });
      }
      let currentPublishAt: Date | null = null;
      const previous = input.stage
        ? await prisma.chapter.findFirst({
          where: { id: req.params.chapterId, projectId: req.params.projectId },
          select: {
            id: true,
            stage: true,
            publishAt: true,
            metadata: true,
            title: true,
            content: true,
            project: { select: { name: true } },
          },
        })
        : null;
      if (input.stage && !previous) return reply.status(404).send({ error: 'Chapter not found' });
      if (input.stage === 'scheduled' && input.publishAt === undefined) {
        currentPublishAt = previous?.publishAt ?? null;
      }
      let stageFields;
      try {
        stageFields = stageFieldsOf(input, currentPublishAt);
      } catch (err) {
        return reply.status(400).send({ error: err instanceof Error ? err.message : 'Статус главы не подходит' });
      }
      const result = await prisma.chapter.updateMany({
        where: { id: req.params.chapterId, projectId: req.params.projectId },
        data: {
          ...(input.parentId !== undefined && { parentId: input.parentId }),
          ...(input.kind !== undefined && { kind: input.kind }),
          ...(input.title !== undefined && { title: input.title }),
          ...(input.summary !== undefined && { summary: input.summary }),
          ...(input.content !== undefined && { content: toJson(input.content) }),
          ...(input.content !== undefined && { charCount: countPlainText(input.content).chars }),
          ...(input.orderIndex !== undefined && { orderIndex: input.orderIndex }),
          ...(input.wordCount !== undefined && { wordCount: input.wordCount }),
          ...(input.eventId !== undefined && { eventId: input.eventId }),
          ...(input.locationId !== undefined && { locationId: input.locationId }),
          ...(input.metadata !== undefined && { metadata: toJson(input.metadata) }),
          ...stageFields,
        },
      });
      if (result.count === 0) return reply.status(404).send({ error: 'Chapter not found' });
      if (previous && input.stage && input.stage !== previous.stage) {
        const saved = await prisma.chapter.findUnique({
          where: { id: previous.id },
          select: { metadata: true, title: true, content: true },
        });
        const leavingPublic = input.stage !== 'published'
          && (!chapterIsHidden(previous.metadata) || previous.stage === 'published');
        if (input.stage === 'published') {
          await prisma.chapter.update({
            where: { id: previous.id },
            data: { metadata: toJson(revealMetadata(saved?.metadata ?? previous.metadata)) },
          });
        } else if (leavingPublic && saved) {
          await prisma.chapter.update({
            where: { id: previous.id },
            data: { metadata: toJson(hideMetadata(saved.metadata)) },
          });
          await withdrawChapterRemotes(req.user!.id, {
            id: previous.id,
            title: saved.title,
            content: saved.content,
            book: previous.project.name,
          });
        }
      }
      const chapter = await prisma.chapter.findUnique({
        where: { id: req.params.chapterId },
      });
      if (chapter && isTimelineReady(chapter.stage) && (input.stage !== undefined || input.content !== undefined)) {
        await queueTimelineAfterSave(req, req.params.chapterId);
      }
      return { chapter };
    },
  );

  app.delete<{ Params: ChapterParam }>(
    '/api/projects/:projectId/chapters/:chapterId',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const result = await prisma.chapter.deleteMany({
        where: { id: req.params.chapterId, projectId: req.params.projectId },
      });
      if (result.count === 0) return reply.status(404).send({ error: 'Chapter not found' });
      return reply.status(204).send();
    },
  );

  // ----- Content-only PATCH (autosave-friendly) ---------------------------

  app.patch<{ Params: ChapterParam }>(
    '/api/projects/:projectId/chapters/:chapterId/content',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const input = chapterContentSchema.parse(req.body);

      // Автоверсии: страховка от потери рукописи (BUG-63). Создаём ревизию
      // ПЕРЕД перезаписью, если (а) радикальное сокращение текста — похоже
      // на затирание, или (б) с последней ревизии прошло больше минуты.
      // Content (тяжёлый JSONB) грузим ТОЛЬКО когда ревизия реально будет
      // создана — автосейв ходит каждые ~8 секунд и не должен читать
      // содержимое сцены целиком на каждый запрос.
      // Предчек одним raw-запросом (wordCount + дата последней ревизии):
      // два findFirst через движок Prisma стоили ~8ms на каждый автосейв.
      const [before] = await prisma.$queryRaw<
        Array<{ wordCount: number | null; lastRevAt: Date | null }>
      >(Prisma.sql`
        SELECT c."wordCount",
               (SELECT max(r."createdAt") FROM chapter_revisions r
                 WHERE r."chapterId" = c.id) AS "lastRevAt"
        FROM chapters c
        WHERE c.id = ${req.params.chapterId} AND c."projectId" = ${req.params.projectId}
      `);
      if (before) {
        const beforeWords = before.wordCount ?? 0;
        const afterWords = input.wordCount ?? 0;
        // Порог с 20 снижен до 4: сцены QA-раундов короче 20 слов и защита
        // не срабатывала — текст терялся безвозвратно. Любое сокращение
        // до ≤2 слов при ≥4 раньше — подозрительно на затирание.
        const looksLikeWipe = beforeWords >= 4 && afterWords <= 2;
        const stale = !before.lastRevAt || Date.now() - before.lastRevAt.getTime() > 60_000;
        if (looksLikeWipe || stale) {
          const [content, keptAuto] = await prisma.$transaction([
            prisma.chapter.findUnique({
              where: { id: req.params.chapterId },
              select: { content: true },
            }),
            // Ротация авто-ревизий: держим последние 50 на сцену. Ручные
            // снапшоты (label без префикса «авто») не трогаем.
            prisma.chapterRevision.findMany({
              where: { chapterId: req.params.chapterId, label: { startsWith: 'авто' } },
              orderBy: { createdAt: 'desc' },
              take: 50,
              select: { id: true },
            }),
          ]);
          const label = looksLikeWipe ? 'авто · перед затиранием' : 'автосохранение';
          await prisma.$transaction([
            prisma.chapterRevision.create({
              data: {
                chapterId: req.params.chapterId,
                authorId: req.user!.id,
                label,
                content: (content?.content ?? {}) as object,
                wordCount: beforeWords,
              },
            }),
            ...(keptAuto.length === 50
              ? [
                  prisma.chapterRevision.deleteMany({
                    where: {
                      chapterId: req.params.chapterId,
                      label: { startsWith: 'авто' },
                      id: { notIn: keptAuto.map((r) => r.id) },
                    },
                  }),
                ]
              : []),
          ]);
        }
      }

      // Запись + ответ одним UPDATE ... RETURNING: отдельный findUnique
      // после updateMany добавлял ~4ms на каждый автосейв.
      const json = JSON.stringify(input.content);
      const chars = countPlainText(input.content).chars;
      // Compare inside UPDATE, including after a concurrent writer releases the lock.
      // Freshly created chapters may only have their original timestamp.
      const match = input.expectedContentVersion
        ? Prisma.sql`md5(content::text) = ${input.expectedContentVersion}`
        : input.expectedUpdatedAt
          ? Prisma.sql`"updatedAt" = ${new Date(input.expectedUpdatedAt)}`
          : Prisma.sql`TRUE`; // Older clients without a version.
      const updated = await prisma.$queryRaw<
        Array<{ id: string; wordCount: number; updatedAt: Date; stage: string; timelineEnabled: boolean | null }>
      >(Prisma.sql`
        UPDATE chapters
        SET content = ${json}::jsonb,
            "charCount" = ${chars},
            "updatedAt" = now()
            ${input.wordCount !== undefined ? Prisma.sql`, "wordCount" = ${input.wordCount}` : Prisma.empty}
        WHERE id = ${req.params.chapterId} AND "projectId" = ${req.params.projectId}
          AND (${match} OR content = ${json}::jsonb)
        RETURNING id, "wordCount", "updatedAt", md5(content::text) AS "contentVersion", stage,
          (SELECT settings #> '{timelineAnalysis,enabled}' = 'true'::jsonb FROM projects WHERE id = ${req.params.projectId}) AS "timelineEnabled"
      `);
      if (!updated[0] && (input.expectedContentVersion || input.expectedUpdatedAt)) {
        const { chapterId, projectId } = req.params;
        const authorId = req.user!.id;
        const source = await prisma.chapter.findFirst({ where: { id: chapterId, projectId }, select: { id: true } });
        if (!source) return reply.status(404).send({ error: 'Chapter not found' });
        // Retrying the identical request (e.g. at page unload) reuses the same copy.
        const id = 'conflict-' + createHash('sha256').update(JSON.stringify([chapterId, authorId,
          input.expectedContentVersion ?? input.expectedUpdatedAt, input.content])).digest('hex');
        try {
          await prisma.chapterRevision.upsert({
            where: { id }, update: {},
            create: { id, chapterId, authorId, label: 'Конфликт версий · копия из другой вкладки',
              content: toJson(input.content), wordCount: input.wordCount ?? 0 },
          });
        } catch (error) {
          const code = 'CHAPTER_CONFLICT_COPY_FAILED';
          const sourceId = [projectId, chapterId, req.id].join('/');
          req.log.fatal({ code, severity: 'critical', taskId: 'tm-3e9wh', sourceId, err: error }, 'Не удалось сохранить копию при конфликте версий');
          await alertInvariantOperators(code, sourceId).catch(err => req.log.error({ err, code }, 'Не удалось отправить уведомление'));
          return reply.status(500).send({ code, error: 'Скопируйте текст перед закрытием. Копию сохранить не удалось.' });
        }
        req.log.info({ code: 'CHAPTER_CONTENT_CONFLICT', projectId, chapterId, revisionId: id }, 'Устаревшая версия сохранена отдельно');
        return reply.status(409).send({ code: 'CHAPTER_CONTENT_CONFLICT',
          error: 'Текст уже изменён. Ваша версия сохранена отдельно в истории.', details: { revisionId: id } });
      }
      if (!updated[0]) {
        return reply.status(404).send({ error: 'Chapter not found' });
      }
      const { stage, timelineEnabled, ...chapter } = updated[0];
      if (timelineEnabled && isTimelineReady(stage)) await queueTimelineAfterSave(req, req.params.chapterId);
      return { chapter };
    },
  );

  // ----- Batch reorder ----------------------------------------------------

  app.post<{ Params: ProjectParam }>(
    '/api/projects/:projectId/chapters/reorder',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const input = chapterReorderSchema.parse(req.body);
      // Verify every id belongs to this project
      const ids = input.items.map((i) => i.id);
      const owned = await prisma.chapter.findMany({
        where: { id: { in: ids }, projectId: req.params.projectId },
        select: { id: true },
      });
      if (owned.length !== ids.length) {
        return reply.status(400).send({ error: 'Some chapters not in project' });
      }
      // Verify parentIds also belong to the same project (or null)
      const parentIds = input.items
        .map((i) => i.parentId)
        .filter((p): p is string => Boolean(p));
      if (parentIds.length > 0) {
        const parentsOk = await prisma.chapter.count({
          where: { id: { in: parentIds }, projectId: req.params.projectId },
        });
        if (parentsOk !== new Set(parentIds).size) {
          return reply.status(400).send({ error: 'Some parents not in project' });
        }
      }
      await prisma.$transaction(
        input.items.map((item) =>
          prisma.chapter.update({
            where: { id: item.id },
            data: { parentId: item.parentId ?? null, orderIndex: item.orderIndex },
          }),
        ),
      );
      return { updated: input.items.length };
    },
  );

  // ----- Scene mentions ---------------------------------------------------

  app.get<{ Params: ChapterParam }>(
    '/api/projects/:projectId/chapters/:chapterId/mentions',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const chapter = await prisma.chapter.findFirst({
        where: { id: req.params.chapterId, projectId: req.params.projectId },
        select: { id: true },
      });
      if (!chapter) return reply.status(404).send({ error: 'Chapter not found' });
      const mentions = await prisma.sceneMention.findMany({
        where: { sceneId: req.params.chapterId },
      });
      return { mentions };
    },
  );

  app.put<{ Params: ChapterParam }>(
    '/api/projects/:projectId/chapters/:chapterId/mentions',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const chapter = await prisma.chapter.findFirst({
        where: { id: req.params.chapterId, projectId: req.params.projectId },
        select: { id: true },
      });
      if (!chapter) return reply.status(404).send({ error: 'Chapter not found' });
      const input = sceneMentionsReplaceSchema.parse(req.body);

      // Replace strategy: delete existing, insert new (single transaction)
      const created = await prisma.$transaction([
        prisma.sceneMention.deleteMany({ where: { sceneId: req.params.chapterId } }),
        ...(input.mentions.length > 0
          ? [
              prisma.sceneMention.createMany({
                data: input.mentions.map((m) => ({
                  sceneId: req.params.chapterId,
                  entityType: m.entityType,
                  entityId: m.entityId,
                  count: m.count ?? 1,
                })),
                skipDuplicates: true,
              }),
            ]
          : []),
      ]);
      return { count: input.mentions.length, applied: created.length - 1 };
    },
  );

  // List all chapters/scenes that mention a given entity (for sidebar)
  app.get<{ Params: { projectId: string; entityType: string; entityId: string } }>(
    '/api/projects/:projectId/scene-mentions/:entityType/:entityId',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const mentions = await prisma.sceneMention.findMany({
        where: {
          entityType: req.params.entityType,
          entityId: req.params.entityId,
          scene: { projectId: req.params.projectId },
        },
        include: {
          scene: { select: { id: true, title: true, kind: true, parentId: true } },
        },
      });
      return { mentions };
    },
  );

  // ----- Chapter revisions / drafts ---------------------------------------

  app.get<{ Params: ChapterParam }>(
    '/api/projects/:projectId/chapters/:chapterId/revisions',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      if (!(await ownerHasRevisionHistory(req.params.projectId))) {
        return reply.status(402).send({ error: 'История версий доступна на платном тарифе владельца проекта.' });
      }
      const chapter = await prisma.chapter.findFirst({
        where: { id: req.params.chapterId, projectId: req.params.projectId },
        select: { id: true },
      });
      if (!chapter) return reply.status(404).send({ error: 'Chapter not found' });
      const revisions = await prisma.chapterRevision.findMany({
        where: { chapterId: req.params.chapterId },
        orderBy: { createdAt: 'desc' },
        // Лимит: за месяцы работы автосейв накапливает сотни ревизий на
        // сцену — тянуть весь список в историю незачем.
        take: 100,
        select: revisionListSelect,
      });
      return { revisions };
    },
  );

  // Recovery of one's own conflicting drafts must also work without paid history.
  app.get<{ Params: ChapterParam }>(
    '/api/projects/:projectId/chapters/:chapterId/conflict-copies',
    async (req, reply) => {
      const { projectId, chapterId } = req.params;
      if (!(await assertProjectOwnership(projectId, req.user!.id))) return reply.status(404).send({ error: 'Project not found' });
      const copies = await prisma.chapterRevision.findMany({
        where: { chapterId, chapter: { projectId }, authorId: req.user!.id, id: { startsWith: 'conflict-' } },
        orderBy: { createdAt: 'desc' }, take: 100, select: { id: true, createdAt: true, wordCount: true },
      });
      return { copies };
    },
  );

  // Snapshot current content as a new revision
  app.post<{ Params: ChapterParam }>(
    '/api/projects/:projectId/chapters/:chapterId/revisions',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      if (!(await ownerHasRevisionHistory(req.params.projectId))) {
        return reply.status(402).send({ error: 'История версий доступна на платном тарифе владельца проекта.' });
      }
      const chapter = await prisma.chapter.findFirst({
        where: { id: req.params.chapterId, projectId: req.params.projectId },
        select: { content: true, wordCount: true },
      });
      if (!chapter) return reply.status(404).send({ error: 'Chapter not found' });
      const input = chapterRevisionCreateSchema.parse(req.body ?? {});
      const revision = await prisma.chapterRevision.create({
        data: {
          chapterId: req.params.chapterId,
          authorId: req.user!.id,
          label: input.label ?? null,
          content: chapter.content as object,
          wordCount: chapter.wordCount,
        },
        select: revisionListSelect,
      });
      return reply.status(201).send({ revision });
    },
  );

  app.get<{ Params: RevisionParam }>(
    '/api/projects/:projectId/chapters/:chapterId/revisions/:revisionId',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const ownConflict = req.params.revisionId.startsWith('conflict-');
      if (!ownConflict && !(await ownerHasRevisionHistory(req.params.projectId))) {
        return reply.status(402).send({ error: 'История версий доступна на платном тарифе владельца проекта.' });
      }
      const revision = await prisma.chapterRevision.findFirst({
        where: {
          ...(ownConflict ? { authorId: req.user!.id } : {}),
          id: req.params.revisionId,
          chapterId: req.params.chapterId,
          chapter: { projectId: req.params.projectId },
        },
      });
      if (!revision) return reply.status(404).send({ error: 'Revision not found' });
      return { revision };
    },
  );

  // Restore a revision into the chapter
  app.post<{ Params: RevisionParam }>(
    '/api/projects/:projectId/chapters/:chapterId/revisions/:revisionId/restore',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      if (!(await ownerHasRevisionHistory(req.params.projectId))) {
        return reply.status(402).send({ error: 'История версий доступна на платном тарифе владельца проекта.' });
      }
      const revision = await prisma.chapterRevision.findFirst({
        where: {
          id: req.params.revisionId,
          chapterId: req.params.chapterId,
          chapter: { projectId: req.params.projectId },
        },
      });
      if (!revision) return reply.status(404).send({ error: 'Revision not found' });
      const chapter = await prisma.chapter.update({
        where: { id: req.params.chapterId },
        data: {
          content: revision.content as object,
          wordCount: revision.wordCount,
        },
      });
      if (isTimelineReady(chapter.stage)) await queueTimelineAfterSave(req, req.params.chapterId);
      return { chapter };
    },
  );

  app.delete<{ Params: RevisionParam }>(
    '/api/projects/:projectId/chapters/:chapterId/revisions/:revisionId',
    async (req, reply) => {
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      if (!(await ownerHasRevisionHistory(req.params.projectId))) {
        return reply.status(402).send({ error: 'История версий доступна на платном тарифе владельца проекта.' });
      }
      // verify chain
      const ok = await prisma.chapterRevision.findFirst({
        where: {
          id: req.params.revisionId,
          chapterId: req.params.chapterId,
          chapter: { projectId: req.params.projectId },
        },
        select: { id: true },
      });
      if (!ok) return reply.status(404).send({ error: 'Revision not found' });
      await prisma.chapterRevision.delete({ where: { id: req.params.revisionId } });
      return reply.status(204).send();
    },
  );
};
