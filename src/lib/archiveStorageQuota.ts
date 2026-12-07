import type { prisma } from './prisma.js';
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
import { storageSql } from '../routes/account.js';
import { getTier, MB } from './tiers.js';
import { serviceAccess } from './serviceSubscriptions.js';
export async function assertArchiveStorage(tx: Tx, userId: string, extraBytes = 0) {
  const tier = getTier((await serviceAccess(tx, userId)).plan);
  if (tier.storageLimitMb == null) return;
  const [text, files] = await Promise.all([tx.$queryRaw<Array<{ total: bigint }>>(storageSql(userId)), tx.storedFile.aggregate({ where: { userId }, _sum: { sizeBytes: true } })]);
  if (Number(text[0]?.total ?? 0) + (files._sum.sizeBytes ?? 0) + extraBytes > tier.storageLimitMb * MB) throw Object.assign(new Error('Недостаточно места тарифа для материалов архива или фона.'), { statusCode: 403 });
}
