import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { projectTransaction } from './projectTransaction.js';
type WorldTx = Parameters<Parameters<typeof projectTransaction>[0]>[0];
import { serviceAccess } from './serviceSubscriptions.js';
export const WORLD_HISTORY_KEYS = [
  'worldPages',
  'worldTables',
  'worldImages',
  'worldLooks',
  'worldNotes',
] as const;
export function worldCanvasSnapshot(settings: unknown) {
  const value = (settings || {}) as Record<string, unknown>;
  return Object.fromEntries(
    WORLD_HISTORY_KEYS.map((key) => [
      key,
      value[key] ??
        (key === 'worldNotes'
          ? ''
          : key === 'worldTables' || key === 'worldImages'
            ? []
            : {}),
    ]),
  );
}
export function encodeWorldSnapshot(snapshot: unknown) {
  const raw = Buffer.from(JSON.stringify(snapshot));
  if (raw.length > 32 * 1024 * 1024)
    throw Object.assign(new Error('Снимок холста превышает 32 МБ'), {
      statusCode: 413,
    });
  return {
    hash: createHash('sha256').update(raw).digest('hex'),
    data: gzipSync(raw),
  };
}
export function decodeWorldSnapshot(data: Uint8Array, hash: string) {
  const raw = gunzipSync(data, { maxOutputLength: 32 * 1024 * 1024 });
  if (createHash('sha256').update(raw).digest('hex') !== hash)
    throw Object.assign(new Error('Повреждён снимок холста'), {
      incidentCode: 'WORLD_HISTORY_CORRUPT',
      statusCode: 500,
    });
  return worldCanvasSnapshot(JSON.parse(raw.toString()));
}
export async function paidWorldHistory(
  db: Parameters<typeof serviceAccess>[0],
  ownerId: string,
) {
  return (await serviceAccess(db, ownerId)).plan !== 'test';
}
export async function saveWorldRevision(
  tx: WorldTx,
  projectId: string,
  ownerId: string,
  actorId: string,
  settings: unknown,
  label: string,
) {
  if (!(await paidWorldHistory(tx, ownerId))) return null;
  const encoded = encodeWorldSnapshot(worldCanvasSnapshot(settings));
  const latest = await tx.worldCanvasRevision.findFirst({
    where: { projectId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, hash: true },
  });
  if (latest?.hash === encoded.hash && label !== 'Снимок вручную')
    return latest.id;
  const id = randomUUID();
  await tx.worldCanvasRevision.create({
    data: {
      id,
      projectId,
      actorId,
      label: label.slice(0, 120),
      sizeBytes: encoded.data.length,
      ...encoded,
    },
  });
  const rows = await tx.worldCanvasRevision.findMany({
    where: { projectId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, sizeBytes: true },
  });
  let bytes = 0;
  const remove: string[] = [];
  rows.forEach((row, i) => {
    bytes += row.sizeBytes;
    if (i >= 50 || (i > 0 && bytes > 64 * 1024 * 1024)) remove.push(row.id);
  });
  if (remove.length)
    await tx.worldCanvasRevision.deleteMany({
      where: { id: { in: remove }, projectId },
    });
  return id;
}
