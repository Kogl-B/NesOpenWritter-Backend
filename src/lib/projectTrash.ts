import { assertDeletionProof, type DeletionProof } from './projectDeletionSecurity.js';
import {assertBookQuota}from'./bookQuota.js';
import { Prisma } from '@prisma/client';
import { prisma } from './prisma.js';
import { projectTransaction } from './projectTransaction.js';
import { logger } from './logger.js';
import { captureError } from './sentry.js';

export const TRASH_DAYS = 30;
export const activeProjectWhere: Prisma.ProjectWhereInput = {
  deletedAt: null, OR: [{ universeId: null }, { universe: { deletedAt: null } }],
};
export const activeProjectSql = Prisma.sql`p."deletedAt" IS NULL AND NOT EXISTS (
  SELECT 1 FROM projects trash_parent WHERE trash_parent.id = p."universeId" AND trash_parent."deletedAt" IS NOT NULL
)`;
export function expiresAt(deletedAt: Date): Date { return new Date(deletedAt.getTime() + TRASH_DAYS * 86_400_000); }

export async function trashProject(id: string, userId: string, proof?: DeletionProof): Promise<boolean> {
  return projectTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    if (proof) { const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { settings: true } }); assertDeletionProof(user.settings, proof); }
    const row = await tx.project.findFirst({ where: { id, ownerId: userId }, select: { deletedAt: true } });
    if (!row) return false;
    if (!row.deletedAt) await tx.project.update({ where: { id }, data: { deletedAt: new Date() } });
    return true;
  });
}
export async function restoreProject(id: string, userId: string): Promise<'restored' | 'missing' | 'parent' | 'expired'> {
  return projectTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const row = await tx.project.findFirst({ where: { id, ownerId: userId, deletedAt: { not: null } }, select: { deletedAt: true, universeId:true, universe: { select: { deletedAt: true } } } });
    if (!row) return 'missing';
    if (row.universe?.deletedAt) return 'parent';
    if (expiresAt(row.deletedAt!).getTime() <= Date.now()) return 'expired';
    const books=row.universeId?1:1+await tx.project.count({where:{universeId:id,ownerId:userId,deletedAt:null}});
    await assertBookQuota(tx,userId,{projects:row.universeId?0:1,books});
    await tx.project.update({ where: { id }, data: { deletedAt: null } });
    return 'restored';
  });
}
/** Lock the same owner row as restore/trash. Delete child books before the Restrict parent FK. */
export async function purgeProject(id: string, userId: string, cutoff?: Date, proof?: DeletionProof): Promise<boolean> {
  return projectTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    if (proof) { const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { settings: true } }); assertDeletionProof(user.settings, proof); }
    const row = await tx.project.findFirst({ where: { id, ownerId: userId, deletedAt: cutoff ? { lte: cutoff } : { not: null } }, select: { universeId: true } });
    if (!row) return false;
    if (!row.universeId) await tx.project.deleteMany({ where: { universeId: id, ownerId: userId } });
    await tx.project.delete({ where: { id } });
    return true;
  });
}
export async function cleanExpiredTrash(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - TRASH_DAYS * 86_400_000);
  const rows = await prisma.project.findMany({ where: { deletedAt: { lte: cutoff } }, select: { id: true, ownerId: true }, orderBy: [{ universeId: 'asc' }, { deletedAt: 'asc' }], take: 50 });
  let removed = 0;
  for (const row of rows) if (await purgeProject(row.id, row.ownerId, cutoff)) removed++;
  if (removed) logger.info({ code: 'PROJECT_TRASH_EXPIRED', removed, retentionDays: TRASH_DAYS }, 'Истёк срок хранения в корзине');
  return removed;
}
export function startTrashCleanup(cleanup: () => Promise<number> = cleanExpiredTrash): () => void {
  let running = false;
  const run = async () => {
    if (running) return; running = true;
    try { await cleanup(); }
    catch (error) { const context = { code: 'PROJECT_TRASH_CLEANUP_FAILED', source: 'projectTrash.ts' }; logger.fatal({ ...context, err: error }, 'Не удалось очистить корзину'); captureError(error, context); }
    finally { running = false; }
  };
  const timer = setInterval(() => void run(), 3_600_000); timer.unref(); void run();
  return () => clearInterval(timer);
}
