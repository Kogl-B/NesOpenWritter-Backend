import type { Prisma } from "@prisma/client";
import type { prisma } from "./prisma.js";
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
import { getTier, type TierDef } from "./tiers.js";
import { serviceAccess } from "./serviceSubscriptions.js";

export const activeOwnedBooks = (
  ownerId: string,
): Prisma.ProjectWhereInput => ({
  ownerId,
  deletedAt: null,
  OR: [{ universeId: null }, { universe: { deletedAt: null } }],
});
export function quotaViolation(
  tier: TierDef,
  usage: { projects: number; books: number },
  add: { projects: number; books: number },
) {
  if (
    tier.projectLimit != null &&
    add.projects > 0 &&
    usage.projects + add.projects > tier.projectLimit
  )
    return {
      code: "PROJECT_LIMIT_REACHED",
      message: `На тарифе «${tier.name}» доступна ${tier.projectLimit} вселенная. Уже используется: ${usage.projects}. Существующие данные сохранены.`,
    };
  if (
    tier.bookLimit != null &&
    add.books > 0 &&
    usage.books + add.books > tier.bookLimit
  )
    return {
      code: "BOOK_LIMIT_REACHED",
      message: `Лимит тарифа «${tier.name}» — ${tier.bookLimit} книг во всех вселенных. Используется: ${usage.books}, требуется мест: ${add.books}. Освободите место или смените тариф.`,
    };
  return null;
}
/** All creation/restore paths serialize on the same owner row, including trash. */
export async function assertBookQuota(
  tx: Tx,
  userId: string,
  add = { projects: 0, books: 1 },
) {
  await tx.$queryRaw`SELECT id FROM users WHERE id=${userId} FOR UPDATE`;
  const { plan } = await serviceAccess(tx, userId),
    tier = getTier(plan);
  const [projects, books] = await Promise.all([
    tx.project.count({
      where: { ownerId: userId, universeId: null, deletedAt: null },
    }),
    tx.project.count({ where: activeOwnedBooks(userId) }),
  ]);
  const problem = quotaViolation(tier, { projects, books }, add);
  if (problem)
    throw Object.assign(new Error(problem.message), {
      statusCode: 403,
      code: problem.code,
    });
}
