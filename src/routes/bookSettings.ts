import type { FastifyPluginAsync } from 'fastify';
import { Prisma } from '@prisma/client';
import { editorialBookSettings, universePresentation, bookSettingsRecord } from '../lib/bookSettings.js';
import { prisma } from '../lib/prisma.js';
import { getProjectAccess } from '../lib/access.js';
import { bookStatusNotices } from '../lib/notify/drafts.js';
import { universeBookPreview } from '../lib/universeCovers.js';
import { thumbnailForPortrait } from '../lib/portraitThumb.js';
import { env } from '../lib/env.js';
import { writeNotices } from '../lib/notify/deliver.js';

const presentationKey = 'universePresentation';
const json = (object: unknown) => object as Prisma.InputJsonValue;
const groupWhere = (id: string) => ({ OR: [{ id }, { universeId: id }] });
type Params = { id: string };
type Presentation = ReturnType<typeof universePresentation.parse>;
type BookRow = { id: string; name: string; settings: unknown };

function presentation(settings: unknown, books: BookRow[]): Presentation {
  const result = universePresentation.safeParse(bookSettingsRecord(settings)[presentationKey]);
  if (result.success) {
    const ids = new Set(books.map(book => book.id));
    return { ...result.data, cycles: result.data.cycles.map(cycle => ({ ...cycle, bookIds: cycle.bookIds.filter(id => ids.has(id)) })) };
  }
  const legacy = new Map<string, { name: string; items: Array<{ id: string; order: number }> }>();
  for (const book of books) {
    const catalog = bookSettingsRecord(bookSettingsRecord(book.settings).catalog);
    const name = typeof catalog.cycle === 'string' ? catalog.cycle.trim().slice(0, 100) : '';
    if (!name) continue;
    const key = name.normalize('NFKC').toLocaleLowerCase('ru');
    const cycle = legacy.get(key) ?? { name, items: [] };
    cycle.items.push({ id: book.id, order: typeof catalog.cycleOrder === 'number' ? catalog.cycleOrder : 10_000 });
    legacy.set(key, cycle);
  }
  return { avatar: '', cycles: [...legacy.values()].map(({ name, items }, index) => ({
    id: 'legacy-' + index, name, bookIds: items.sort((a, b) => a.order - b.order).map(item => item.id),
  })) };
}

export const bookSettingsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: Params }>('/api/projects/:id/universe-books', async (req, reply) => {
    app.requireAuth(req);
    const myRole = await getProjectAccess(req.params.id, req.user!.id);
    if (!myRole) return reply.code(404).send({error:'Проект не найден.'});
    const selected = await prisma.project.findUnique({where:{id:req.params.id}, select:{id:true,universeId:true}});
    if (!selected) return reply.code(404).send({error:'Проект не найден.'});
    const rootId = selected.universeId ?? selected.id;
    const rows = await prisma.$queryRaw<Array<{id:string;name:string;universeName:string|null;description:string|null;settings:unknown}>>`
      SELECT id,name,"universeName",description,jsonb_build_object('cover',settings->'cover','structure',settings->'structure') AS settings
      FROM projects WHERE id=${rootId} OR "universeId"=${rootId} ORDER BY "createdAt",id
    `;
    const root = rows.find(row=>row.id===rootId);
    if (!root) return reply.code(404).send({error:'Проект не найден.'});
    return {id:rootId,name:root.universeName??root.name,myRole,description:root.description,books:[root,...rows.filter(row=>row.id!==rootId)].map(row=>universeBookPreview(row,rootId,env.R2_PUBLIC_BASE_URL))};
  });

  app.get<{ Params: {id:string;bookId:string} }>('/api/projects/:id/universe-cover/:bookId', async (req, reply) => {
    app.requireAuth(req);
    if (!await getProjectAccess(req.params.id, req.user!.id)) return reply.code(404).send({error:'Проект не найден.'});
    const [book] = await prisma.$queryRaw<Array<{cover:string|null}>>`
      SELECT settings->>'cover' AS cover FROM projects WHERE id=${req.params.bookId}
      AND (id=${req.params.id} OR "universeId"=${req.params.id})
    `;
    const image = book?.cover ? await thumbnailForPortrait(book.cover,env.R2_PUBLIC_BASE_URL,{width:240,height:360,fit:'inside'}) : null;
    if (!image) return reply.code(404).send({error:'Обложка не найдена или недоступна.'});
    return reply.type('image/webp').header('Cache-Control','private, max-age=300').send(image);
  });

  app.get<{ Params: Params }>('/api/projects/:id/universe-presentation', async (req, reply) => {
    app.requireAuth(req);
    const { id } = req.params;
    if (!await getProjectAccess(id, req.user!.id)) return reply.code(404).send({ error: 'Вселенная не найдена.' });
    const root = await prisma.project.findFirst({ where: { id, universeId: null }, select: { settings: true } });
    if (!root) return reply.code(404).send({ error: 'Вселенная не найдена.' });
    const books = await prisma.project.findMany({ where: groupWhere(id), select: { id: true, name: true, settings: true }, orderBy: { createdAt: 'asc' } });
    return presentation(root.settings, books);
  });

  app.put<{ Params: Params }>('/api/projects/:id/universe-presentation', async (req, reply) => {
    app.requireAuth(req);
    const { id } = req.params;
    let input = universePresentation.parse(req.body);
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${req.user!.id} FOR UPDATE`;
      const rows = await tx.$queryRaw<BookRow[]>`
        SELECT id, name, settings FROM projects WHERE "ownerId" = ${req.user!.id}
          AND ((id = ${id} AND "universeId" IS NULL) OR "universeId" = ${id})
        ORDER BY id FOR UPDATE
      `;
      if (!rows.some(row => row.id === id)) return 'missing';
      const previous = presentation(rows.find(row => row.id === id)!.settings, rows);
      input = { ...input, cover: input.cover ?? previous.cover ?? '', cycles: input.cycles.map(cycle => ({ ...cycle, cover: cycle.cover ?? previous.cycles.find(old => old.id === cycle.id)?.cover ?? '' })) };
      const ids = new Set(rows.map(row => row.id));
      if (input.cycles.some(cycle => cycle.bookIds.some(book => !ids.has(book)))) return 'foreign';
      const order = new Map(input.cycles.flatMap(cycle => cycle.bookIds.map((book, index) =>
        [book, { cycle: cycle.name, cycleOrder: index + 1, cycleId: id + ':' + cycle.id }] as const)));
      for (const row of rows) {
        const settings = bookSettingsRecord(row.settings);
        const catalog = bookSettingsRecord(settings.catalog);
        const position = order.get(row.id);
        const cycleChanged = (position?.cycle ?? '') !== (catalog.cycle ?? '');
        const orderChanged = (position?.cycleOrder ?? null) !== (catalog.cycleOrder ?? null);
        const identityChanged = (position?.cycleId ?? '') !== (catalog.cycleId ?? '');
        if (cycleChanged || orderChanged || identityChanged) {
          settings.catalog = {
            ...catalog,
            cycle: position?.cycle ?? '',
            cycleOrder: position?.cycleOrder ?? null,
            cycleId: position?.cycleId ?? '',
            ...(!position && { cycleBranch: '', cycleEntry: false }),
          };
        }
        if (row.id === id) settings[presentationKey] = input;
        if (row.id === id || cycleChanged || orderChanged || identityChanged) {
          await tx.project.update({ where: { id: row.id }, data: { settings: json(settings) } });
        }
      }
      return 'saved';
    });
    if (result === 'missing') return reply.code(404).send({ error: 'Вселенная не найдена.' });
    if (result === 'foreign') return reply.code(400).send({ error: 'К циклу можно добавить только книги этой вселенной.' });
    return input;
  });

  app.put<{ Params: Params }>('/api/projects/:id/book-settings', async (req, reply) => {
    app.requireAuth(req);
    const { id } = req.params;
    const input = editorialBookSettings.parse(req.body);
    const saved = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${req.user!.id} FOR UPDATE`;
      const [row] = await tx.$queryRaw<Array<{ name: string; settings: unknown; universeId: string | null; universeName: string | null }>>`
        SELECT name, settings, "universeId", "universeName" FROM projects WHERE id = ${id} AND "ownerId" = ${req.user!.id} FOR UPDATE
      `;
      if (!row) return null;
      const settings = bookSettingsRecord(row.settings);
      const catalog = bookSettingsRecord(settings.catalog);
      const previousStatus = catalog.status;
      settings.catalog = {
        ...catalog, published: input.visibility === 'public', visibility: input.visibility,
        form: input.form, coauthors: input.coauthors, genres: input.genres,
        tags: [...new Set(input.tags)], authorNote: input.authorNote, status: input.status, adult: input.adult,
        ...(catalog.cycle && input.cycleBranch !== undefined ? { cycleBranch: input.cycleBranch } : {}),
        ...(catalog.cycle && input.cycleEntry !== undefined ? { cycleEntry: input.cycleEntry } : {}),
      };
      settings.readerAccess = {
        ...bookSettingsRecord(settings.readerAccess), protectCopy: input.protectCopy,
        download: input.download, allowDownload: input.download !== 'none', comments: input.comments,
      };
      settings.cover = input.cover;
      if (input.cycleEntry && typeof catalog.cycle === 'string' && catalog.cycle.trim()) {
        const scope = typeof catalog.cycleId === 'string' && catalog.cycleId
          ? Prisma.sql`settings #>> '{catalog,cycleId}' = ${catalog.cycleId}`
          : Prisma.sql`COALESCE(settings #>> '{catalog,cycleId}', '') = '' AND btrim(settings #>> '{catalog,cycle}') = ${catalog.cycle.trim()}`;
        await tx.$executeRaw`
          UPDATE projects SET settings = jsonb_set(settings, '{catalog,cycleEntry}', 'false'::jsonb)
          WHERE "ownerId" = ${req.user!.id} AND id <> ${id} AND ${scope}
            AND settings #> '{catalog,cycleEntry}' = 'true'::jsonb
        `;
      }
      const project = await tx.project.update({ where: { id }, data: {
        name: input.name, description: input.description, settings: json(settings),
        ...(!row.universeId && { universeName: row.universeName ?? row.name }),
      } });
      return { project, previousStatus };
    });
    if (!saved) return reply.code(404).send({ error: 'Книга не найдена.' });
    if (input.visibility !== 'private' && input.status !== 'writing' && saved.previousStatus !== input.status) {
      const subs = await prisma.bookSubscription.findMany({
        where: { projectId: id, userId: { not: req.user!.id } }, select: { userId: true },
      });
      await writeNotices(bookStatusNotices({
        actorId: req.user!.id, projectId: id, bookTitle: input.name, status: input.status,
        subscriberIds: subs.map(row => row.userId),
      }));
    }
    return { project: saved.project };
  });
};
