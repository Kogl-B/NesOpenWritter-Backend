import { decodeWorldSnapshot, encodeWorldSnapshot } from './worldCanvasHistory.js';
import { assertArchiveStorage } from './archiveStorageQuota.js';
import { rootHasBook } from './universeLifecycle.js';
import { Prisma } from '@prisma/client';
import JSZip from 'jszip';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, Readable } from 'node:stream';
import { prisma } from './prisma.js';
import { logger } from './logger.js';
import { captureError } from './sentry.js';
import { assertBookQuota } from './bookQuota.js';
import { env } from './env.js';
import { putPublicObject, removePublicObject } from './r2.js';
import { settingsRecord } from './wallet.js';

export const ARCHIVE_APP = 'openwritter.universe';
export const ARCHIVE_SITE = 'https://openwritter.app';
export const ARCHIVE_LIMIT = 256 * 1024 * 1024;
const FILE_LIMIT = 64 * 1024 * 1024;
const MATERIALS = new Set(['Project','DictionaryEntry','Character','CharacterRelation','GenealogyEdge','Item','ItemTimelinePoint','Location','TimelineEvent','EventCharacter','EventItem','CharacterPosition','Chapter','Tag','EntityTag','MapElement','MapDrawing','ChapterRevision','SceneMention','WorldSnapshot','Calculator','CharacterLedger','RpgPointAllocation','WikiPage','Currency','Resource','TradeRoute','TradeRouteResource','KnowledgeEntry','Calendar','TraitInheritance','InvestigationPin','InvestigationThread','WorldCanvasRevision']);
const NON_MATERIALS = new Set(['StoredFile','ExportJob','ProjectCollaborator','ReaderReport','BookReaction','BookEmojiReaction','BookSubscription','BookView','AiUsage','AiJob','BookComment','ReadProgress','ReadingPosition','PublishLink','PublishDelivery','ReaderNotice']);
export function archiveCoverageMissing(names = Prisma.dmmf.datamodel.models.filter(m => m.fields.some(f => f.name === 'projectId')).map(m => m.name)) { return names.filter(name => !MATERIALS.has(name) && !NON_MATERIALS.has(name)); }
function assertArchiveCoverage() {
 const missing = archiveCoverageMissing(); if (!missing.length) return;
 const context = { code: 'UNIVERSE_ARCHIVE_COVERAGE_MISSING', models: missing, source: 'universeArchive.ts' };
 const error = Object.assign(new Error('Архив не создан: новый раздел ещё не включён в формат резервной копии.'), { statusCode: 503 });
 logger.fatal(context, error.message); captureError(error, context); throw error;
}
const models = Prisma.dmmf.datamodel.models.filter(model => MATERIALS.has(model.name));
type Model = (typeof models)[number];
type Row = Record<string, unknown>;
type Delegate = { findMany(args: unknown): Promise<Row[]> };
type Tables = Record<string, Row[]>;
type Meta = { authorNickname: string; website: string; exportedAt: string; timezone: 'UTC'; sourceUniverse: string; sourceAuthorId: string; selectedCycleId: string | null };
type Asset = { path: string; sourceUrl: string; key?: string; projectId: string; kind: string; contentType: string; size: number; sha256: string };
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const serial = (value: unknown) => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v);
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const modelName = (name: string) => name[0]!.toLowerCase() + name.slice(1);
const relationFields = (model: Model) => model.fields.filter(field => field.kind === 'object' && field.relationFromFields?.length);
const quoteIdentifier = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const allStrings = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(allStrings) : value && typeof value === 'object' && !ArrayBuffer.isView(value) ? Object.entries(value).flatMap(([key, child]) => [key, ...allStrings(child)]) : [];
function rowKey(row: Row) { return typeof row.id === 'string' ? row.id : serial(row); }
function parseArchiveJson(text: string): unknown { try { const parsed = JSON.parse(text); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object expected'); return parsed; } catch { throw fail(400, 'Повреждён JSON архива.'); } }
export function archivePathValid(path: string) { return !!path && path.length < 240 && !path.includes('\\') && !path.startsWith('/') && !path.split('/').some(part => part === '..' || part === '' || /^[a-z]:$/i.test(part)); }

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
async function collectMaterials(db: Tx, rootId: string, userId: string, cycleId?: string) {
  const root = await db.project.findFirst({ where: { id: rootId, ownerId: userId, universeId: null, deletedAt: null } });
  if (!root) throw fail(404, 'Вселенная не найдена или нет права архивирования.');
  const universe = await db.project.findMany({ where: { OR: [{ id: rootId }, { universeId: rootId }], deletedAt: null } });
  const allowedProjects = new Set(universe.map(p => p.id));
  const presentation = settingsRecord(settingsRecord(root.settings).universePresentation);
  const cycles = Array.isArray(presentation.cycles) ? presentation.cycles.map(settingsRecord) : [];
  const cycle = cycleId ? cycles.find(c => c.id === cycleId) : undefined;
  if (cycleId && !cycle) throw fail(404, 'Цикл не найден.');
  const requestedBooks = cycle ? new Set(Array.isArray(cycle.bookIds) ? cycle.bookIds.filter((id): id is string => typeof id === 'string') : []) : new Set(universe.map(p => p.id));
  const included = new Set([rootId, ...requestedBooks]);
  if ([...included].some(id => !allowedProjects.has(id))) throw fail(409, 'В цикле есть книга вне этой вселенной.');
  const tables: Tables = Object.fromEntries(models.map(m => [m.name, []]));
  const keys = new Map<string, Set<string>>(models.map(m => [m.name, new Set()]));
  const delegate = (m: Model) => (db as unknown as Record<string, Delegate>)[modelName(m.name)]!;
  const seenDictionaryRefs = new Set<string>();
  async function byIds(model: Model, key: string, ids: string[], extra: Row = {}) {
    const result: Row[] = []; const unique = [...new Set(ids)];
    for (let offset = 0; offset < unique.length; offset += 2000) result.push(...await delegate(model).findMany({ where: { ...extra, [key]: { in: unique.slice(offset, offset + 2000) } } }));
    return result;
  }
  let changed = true;
  const add = (name: string, rows: Row[]) => { for (const row of rows) {
    if (typeof row.projectId === 'string' && !allowedProjects.has(row.projectId)) throw fail(409, 'Материал ссылается на другую вселенную.');
    if (name === 'WorldCanvasRevision' && !row.archiveSnapshot) row.archiveSnapshot = decodeWorldSnapshot(row.data as Uint8Array, String(row.hash));
    const key = rowKey(row); if (!keys.get(name)!.has(key)) { keys.get(name)!.add(key); tables[name]!.push(row); changed = true; }
    if (name === 'Project' && typeof row.id === 'string') included.add(row.id);
  }};
  for (let pass = 0; changed; pass++) {
    if (pass > 100) throw fail(409, 'Слишком глубокие связи материалов.');
    changed = false;
    add('Project', universe.filter(p => included.has(p.id)) as unknown as Row[]);
    for (const model of models) {
      if (model.name === 'Project') continue;
      if (model.fields.some(f => f.name === 'projectId')) {
        const projectIds = model.name === 'Chapter' && cycle ? [...included].filter(id => id !== rootId || requestedBooks.has(rootId)) : [...included];
        add(model.name, await byIds(model, 'projectId', projectIds));
      }
      for (const relation of relationFields(model)) {
        if (!MATERIALS.has(relation.type) || relation.relationFromFields!.length !== 1 || relation.relationToFields?.[0] !== 'id') continue;
        const target = tables[relation.type]!.map(row => row.id).filter((id): id is string => typeof id === 'string');
        if (target.length && !model.fields.some(f => f.name === 'projectId')) add(model.name, await byIds(model, relation.relationFromFields![0]!, target));
      }
    }
    // Include all referenced dictionary cards (including global dictionaries) and FK dependencies.
    const strings = new Set(Object.values(tables).flatMap(allStrings));
    const dictionaryRefs = [...strings].filter(s => s.length < 150 && !seenDictionaryRefs.has(s));
    dictionaryRefs.forEach(id => seenDictionaryRefs.add(id));
    add('DictionaryEntry', await byIds(models.find(m => m.name === 'DictionaryEntry')!, 'id', dictionaryRefs, { userId }));
    for (const model of models) for (const relation of relationFields(model)) {
      if (!MATERIALS.has(relation.type) || relation.relationFromFields!.length !== 1 || relation.relationToFields?.[0] !== 'id') continue;
      const target = models.find(m => m.name === relation.type)!;
      const wanted = tables[model.name]!.map(row => row[relation.relationFromFields![0]!]).filter((id): id is string => typeof id === 'string' && !keys.get(target.name)!.has(id));
      if (!wanted.length) continue;
      const rows = await byIds(target, 'id', wanted, target.name === 'DictionaryEntry' ? { userId } : {});
      if (rows.length !== new Set(wanted).size) throw fail(409, 'Не удалось включить связанную запись в архив.');
      if (target.name === 'Project' && rows.some(row => !allowedProjects.has(String(row.id)))) throw fail(409, 'Зависимая книга находится вне вселенной.');
      add(target.name, rows);
    }
  }
  if (cycle) {
    const archivedRoot = tables.Project!.find(p => p.id === rootId)!;
    archivedRoot.settings = { ...settingsRecord(archivedRoot.settings), ...(tables.Chapter!.some(c => c.projectId === rootId) ? {} : { universeOnly: true }), universePresentation: { ...presentation, cycles: [cycle] } };
  }
  const includedBooks = [...included].filter(id => id !== rootId || rootHasBook(root.settings, tables.Chapter!.filter(c => c.projectId === rootId).length));
  const stored = await db.storedFile.findMany({ where: { projectId: { in: tables.Project!.map(p => String(p.id)) } } });
  return { root, tables, stored, includedBooks, requestedBooks: [...requestedBooks], cycleName: typeof cycle?.name === 'string' ? cycle.name : null };
}

export async function exportUniverseArchive(rootId: string, userId: string, cycleId?: string) {
  assertArchiveCoverage();
  const collected = await prisma.$transaction(tx => collectMaterials(tx, rootId, userId, cycleId), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60000 });
  const author = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true } });
  const meta: Meta = { authorNickname: author.name?.trim() || 'Автор', website: ARCHIVE_SITE, exportedAt: new Date().toISOString(), timezone: 'UTC', sourceUniverse: rootId, sourceAuthorId: userId, selectedCycleId: cycleId ?? null };
  const dir = await mkdtemp(join(tmpdir(), 'ow-universe-'));
  try {
    const zip = new JSZip(); const assets: Asset[] = []; let total = 0;
    const tableChecksums: Record<string, string> = {};
    for (const [name, rows] of Object.entries(collected.tables)) {
      const model = models.find(m => m.name === name)!;
      const serializedRows = rows.map(row => Object.fromEntries(Object.entries(row).map(([key,value]) => [key, model.fields.some(f => f.name === key && f.type === 'Bytes') && value != null ? '\\x' + Buffer.from(value as Uint8Array).toString('hex') : value])));
      const content = serial({ metadata: meta, model: name, rows: serializedRows }); total += Buffer.byteLength(content); if (total > ARCHIVE_LIMIT) throw fail(413, 'Материалы архива превышают 256 МБ.');
      tableChecksums[name] = hash(content); zip.file('tables/' + name + '.json', content);
    }
    const stored = collected.stored;
    const urls = new Set<string>();
    for (const text of Object.values(collected.tables).flatMap(allStrings)) for (const match of text.matchAll(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g)) urls.add(match[0]);
    const base = env.R2_PUBLIC_BASE_URL?.replace(/\/$/, '');
    if (base) for (const text of Object.values(collected.tables).flatMap(allStrings)) {
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      for (const match of text.matchAll(new RegExp(escaped + '/[A-Za-z0-9/%._~-]+', 'g'))) urls.add(match[0]!);
    }
    if (base) for (const f of stored) urls.add(base + '/' + f.key);
    for (const sourceUrl of urls) {
      const f = stored.find(row => base + '/' + row.key === sourceUrl); const filename = 'asset-' + assets.length;
      const path = join(dir, filename); let size = 0; let contentType = 'application/octet-stream';
      if (sourceUrl.startsWith('data:image/')) {
        const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(sourceUrl);
        if (!m) throw fail(400, 'Не удалось прочитать встроенную картинку.');
        const bytes = Buffer.from(m[2]!, 'base64'); size = bytes.length; if (size > FILE_LIMIT) throw fail(413, 'Файл превышает 64 МБ.'); contentType = m[1]!; await writeFile(path, bytes);
      } else {
        if (!base || !sourceUrl.startsWith(base + '/')) throw fail(400, 'Недопустимый источник файла.');
        const response = await fetch(sourceUrl, { redirect: 'error', signal: AbortSignal.timeout(30000) });
        if (!response.ok || !response.body) throw fail(502, 'Файл недоступен. Архив не создан, чтобы не потерять материал.');
        contentType = response.headers.get('content-type')?.split(';')[0] || contentType;
        await pipeline(Readable.fromWeb(response.body as never), new Transform({ transform(chunk: Buffer, _, done) { size += chunk.length; if (size > FILE_LIMIT) done(fail(413, 'Файл превышает 64 МБ.')); else done(null, chunk); } }), createWriteStream(path));
      }
      total += size; if (total > ARCHIVE_LIMIT) throw fail(413, 'Архив превышает 256 МБ.');
      const bytes = await readFile(path); const asset: Asset = { path: 'files/' + filename, sourceUrl: sourceUrl.startsWith('data:image/') ? 'inline-image:' + hash(sourceUrl) : sourceUrl, ...(f ? { key: f.key } : {}), projectId: f?.projectId ?? rootId, kind: f?.kind ?? 'image', contentType, size, sha256: hash(bytes) };
      assets.push(asset); zip.file(asset.path, createReadStream(path)); zip.file(asset.path + '.metadata.json', serial({ metadata: meta, ...asset, sourceUrl: sourceUrl.startsWith('data:') ? 'inline-image' : sourceUrl }));
    }
    const externalReferences = [...new Set(Object.values(collected.tables).flatMap(allStrings).flatMap(text => text.match(/https?:\/\/[^\s\"<>]+/g) ?? []).filter(url => !base || !url.startsWith(base + '/')))];
    const manifest = { externalReferences, excludedNonMaterialData: ['accounts','sessions','payments','access-grants','reader-activity','running-ai-jobs'], app: ARCHIVE_APP, version: 1, metadata: meta, rootId, tables: tableChecksums, assets, includedBooks: collected.includedBooks, requestedBooks: collected.requestedBooks, cycleName: collected.cycleName };
    zip.file('manifest.json', serial(manifest));
    const path = join(dir, 'universe.zip'); await pipeline(zip.generateNodeStream({ type: 'nodebuffer', streamFiles: true, compression: 'DEFLATE', compressionOptions: { level: 4 } }), createWriteStream(path));
    if ((await stat(path)).size > ARCHIVE_LIMIT) throw fail(413, 'Архив превышает 256 МБ.');
    return { path, dir, manifest, filename: `${collected.cycleName ?? collected.root.universeName ?? collected.root.name}.openwritter.zip` };
  } catch (error) { await rm(dir, { recursive: true, force: true }); throw error; }
}

async function boundedEntry(entry: JSZip.JSZipObject, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    const stream = entry.nodeStream() as import('node:stream').Readable;
    stream.on('data', chunk => { const b = Buffer.from(chunk); size += b.length; if (size > limit) { stream.destroy(); reject(fail(413, 'Распакованный файл превышает допустимый размер.')); } else chunks.push(b); });
    stream.once('error', reject); stream.once('end', () => resolve(Buffer.concat(chunks)));
  });
}
export function remapArchiveValue(value: unknown, ids: Map<string, string>, assets: Map<string, string>): unknown {
  if (typeof value === 'string') {
    if (ids.has(value)) return ids.get(value)!;
    let next = value.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, match => assets.get('inline-image:' + hash(match)) ?? match);
    for (const [from, to] of assets) if (next.includes(from)) next = next.replaceAll(from, to);
    for (const [from, to] of ids) if (from.length >= 16 && next.includes(from)) next = next.replaceAll(from, to);
    return next;
  }
  if (Array.isArray(value)) return value.map(v => remapArchiveValue(v, ids, assets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [ids.get(k) ?? k, remapArchiveValue(v, ids, assets)]));
  return value;
}

export async function importUniverseArchive(userId: string, input: Buffer, requestId: string) {
  assertArchiveCoverage();
  if (input.length > ARCHIVE_LIMIT) throw fail(413, 'Архив превышает 256 МБ.');
  let zip: JSZip; try { zip = await JSZip.loadAsync(input, { checkCRC32: false }); } catch { throw fail(400, 'Не удалось прочитать ZIP-архив.'); } const entries = Object.values(zip.files).filter(f => !f.dir);
  if (entries.length > 10000 || entries.some(f => !archivePathValid(f.name) || !archivePathValid((f as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName ?? f.name))) throw fail(400, 'Недопустимые пути или число файлов архива.');
  const manifestEntry = zip.file('manifest.json'); if (!manifestEntry) throw fail(400, 'Нет метаданных архива OpenWritter.');
  const manifest = parseArchiveJson((await boundedEntry(manifestEntry, 8 * 1024 * 1024)).toString()) as Awaited<ReturnType<typeof exportUniverseArchive>>['manifest'];
  if (manifest.app !== ARCHIVE_APP || manifest.version !== 1 || !manifest.tables || !Array.isArray(manifest.assets) || typeof manifest.rootId !== 'string') throw fail(400, 'Формат архива не поддерживается.');
  const tables: Tables = {}; let total = 0; const ids = new Map<string, string>();
  for (const [name, checksum] of Object.entries(manifest.tables)) {
    if (!MATERIALS.has(name)) throw fail(400, 'Недопустимая таблица в архиве.');
    const entry = zip.file('tables/' + name + '.json'); if (!entry) throw fail(400, 'В архиве отсутствует таблица.');
    const bytes = await boundedEntry(entry, ARCHIVE_LIMIT - total); total += bytes.length;
    if (hash(bytes) !== checksum) throw fail(400, 'Контрольная сумма таблицы не совпадает.');
    const table = parseArchiveJson(bytes.toString()) as { rows: Row[] };
    if (!Array.isArray(table.rows) || table.rows.length > 100000) throw fail(400, 'Повреждённая таблица архива.');
    tables[name] = table.rows;
    for (const row of table.rows) { if (!row || typeof row !== 'object' || Array.isArray(row)) throw fail(400, 'Некорректная запись архива.'); if (typeof row.id === 'string' && !ids.has(row.id)) ids.set(row.id, randomUUID()); }
  }
  const projects = tables.Project; if (!projects?.some(p => p.id === manifest.rootId && !p.universeId)) throw fail(400, 'Нет корневой вселенной.');
  if (!manifest.metadata || typeof manifest.metadata.authorNickname !== 'string' || typeof manifest.metadata.website !== 'string' || !Number.isFinite(Date.parse(manifest.metadata.exportedAt))) throw fail(400, 'Не заполнены метаданные автора и времени архива.');
  if (Object.keys(manifest.tables).length !== models.length) throw fail(400, 'Неполный набор разделов архива.');
  if (typeof manifest.metadata.sourceAuthorId === 'string') ids.set(manifest.metadata.sourceAuthorId, userId);
  const rootId = ids.get(manifest.rootId)!; const digest = hash(input); const assetUrls = new Map<string, string>(); const uploaded: Array<{ key: string; projectId: string; sizeBytes: number; kind: string }> = [];
  try {
    for (const asset of manifest.assets) {
      if (!asset || typeof asset.path !== 'string' || typeof asset.contentType !== 'string' || !/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(asset.contentType) || !projects.some(p => p.id === asset.projectId) || !archivePathValid(asset.path) || !asset.path.startsWith('files/') || typeof asset.sourceUrl !== 'string' || typeof asset.sha256 !== 'string') throw fail(400, 'Повреждённое описание файла.');
      const entry = zip.file(asset.path); if (!entry) throw fail(400, 'В архиве отсутствует файл.');
      const bytes = await boundedEntry(entry, Math.min(FILE_LIMIT, ARCHIVE_LIMIT - total)); total += bytes.length;
      if (hash(bytes) !== asset.sha256 || bytes.length !== asset.size) throw fail(400, 'Контрольная сумма файла не совпадает.');
      const projectId = ids.get(asset.projectId) ?? rootId;
      const stored = await putPublicObject({ userId, projectId, kind: 'archive', filename: randomUUID(), contentType: asset.contentType, body: bytes });
      assetUrls.set(asset.sourceUrl, stored.publicUrl); uploaded.push({ key: stored.key, projectId, sizeBytes: bytes.length, kind: asset.kind });
    }
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id=${userId} FOR UPDATE`;
      const existing = await tx.project.findFirst({ where: { ownerId: userId, settings: { path: ['archiveImport','requestId'], equals: requestId } }, select: { id: true, settings: true } });
      if (existing) { if (settingsRecord(settingsRecord(existing.settings).archiveImport).sha256 !== digest) throw fail(409, 'Идентификатор импорта уже использован для другого архива.'); return { id: existing.id, reused: true }; }
      await assertBookQuota(tx, userId, { projects: 1, books: projects.length });
      const pendingUpdates: Array<{ model: Model; row: Row; fields: string[] }> = [];
      const pending = new Set(Object.keys(tables)); const inserted = new Set<string>();
      while (pending.size) {
        let progress = false;
        for (const name of [...pending]) {
          const model = models.find(m => m.name === name)!; const relations = relationFields(model);
          const required = relations.filter(r => r.relationFromFields!.some(f => model.fields.find(field => field.name === f)?.isRequired));
          if (required.some(r => r.type !== name && pending.has(r.type) && !inserted.has(r.type))) continue;
          const fields = model.fields.filter(f => f.kind !== 'object'); const names = new Set(fields.map(f => f.name));
          const rows = tables[name]!.map(source => {
            if (!source || typeof source !== 'object' || Array.isArray(source)) throw fail(400, 'Некорректная запись архива.');
            const row = Object.fromEntries(Object.entries(remapArchiveValue(source, ids, assetUrls) as Row).filter(([key]) => names.has(key)));
            for (const relation of relations) if (relation.type === 'User') for (const field of relation.relationFromFields!) row[field] = userId;
            if (name === 'WorldCanvasRevision') {
              if (!source.archiveSnapshot) throw fail(400, 'Нет содержимого истории холста.');
              const encoded = encodeWorldSnapshot(remapArchiveValue(source.archiveSnapshot, ids, assetUrls));
              row.data = '\\x' + encoded.data.toString('hex'); row.hash = encoded.hash; row.sizeBytes = encoded.data.length;
            }
            if (name === 'Project') {
              row.ownerId = userId; row.deletedAt = null;
              if (source.id === manifest.rootId) row.settings = { ...settingsRecord(row.settings), archiveImport: { requestId, sha256: digest, importedAt: new Date().toISOString(), metadata: manifest.metadata } };
              else if (source.universeId !== manifest.rootId) throw fail(400, 'Книга находится вне корневой вселенной.');
            }
            if (name === 'DictionaryEntry' && !row.projectId) row.projectId = rootId;
            const deferred: string[] = [];
            for (const relation of relations) {
              for (const field of relation.relationFromFields!) {
                if (relation.type === 'User' || row[field] == null) continue;
                if (MATERIALS.has(relation.type) && typeof source[field] === 'string' && !ids.has(String(source[field]))) throw fail(400, 'В архиве отсутствует связанная запись.');
                if (!model.fields.find(f => f.name === field)?.isRequired) { deferred.push(field); }
              }
            }
            if (deferred.length) pendingUpdates.push({ model, row: { ...row }, fields: deferred });
            for (const field of deferred) row[field] = null;
            return row;
          });
          if (rows.length) {
            const dbRows = rows.map(row => Object.fromEntries(fields.map(f => [f.dbName ?? f.name, row[f.name]])));
            const cols = fields.map(f => f.dbName ?? f.name); const table = quoteIdentifier(model.dbName ?? model.name);
            await tx.$executeRaw(Prisma.sql`INSERT INTO ${Prisma.raw(table)} (${Prisma.raw(cols.map(quoteIdentifier).join(','))}) SELECT ${Prisma.raw(cols.map(quoteIdentifier).join(','))} FROM jsonb_populate_recordset(NULL::${Prisma.raw(table)}, ${serial(dbRows)}::jsonb)`);
          }
          pending.delete(name); inserted.add(name); progress = true;
        }
        if (!progress) throw fail(400, 'Циклические обязательные связи в архиве.');
      }
      for (const { model, row, fields } of pendingUpdates) {
        if (typeof row.id !== 'string') throw fail(400, 'Нет идентификатора связанной записи.');
        const table = Prisma.raw(quoteIdentifier(model.dbName ?? model.name));
        for (const field of fields) await tx.$executeRaw(Prisma.sql`UPDATE ${table} SET ${Prisma.raw(quoteIdentifier(field))}=${row[field]} WHERE id=${row.id}`);
      }
      if (uploaded.length) await tx.storedFile.createMany({ data: uploaded.map(file => ({ ...file, userId })) });
      await assertArchiveStorage(tx, userId);
      return { id: rootId, reused: false };
    }, { timeout: 60000 });
    if (result.reused) await Promise.all(uploaded.map(file => removePublicObject(file.key)));
    return { ...result, counts: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.length])), metadata: manifest.metadata };
  } catch (error) { await Promise.allSettled(uploaded.map(file => removePublicObject(file.key))); throw error; }
}
