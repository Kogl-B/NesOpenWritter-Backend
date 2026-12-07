import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { auth } from './auth.js';
import { prisma } from './prisma.js';
import { settingsRecord } from './wallet.js';

export const PROJECT_DELETE_GUARD = 'requireProjectDeletion2FA';
export type DeletionProof = { confirmed: true; twoFactorVerified: boolean };
const confirmation = z.object({ confirmed: z.literal(true), code: z.string().regex(/^\d{6}$/).optional() }).strict();
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

export async function verifyDeletionTotp(req: FastifyRequest, code: string | undefined) {
  if (!code) throw fail(403, 'Введите код аутентификатора для подтверждения удаления.');
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value);
  try {
    await auth.api.verifyTOTP({ body: { code, trustDevice: false }, headers });
  } catch { throw fail(403, 'Неверный или истёкший код аутентификатора.'); }
}
export async function authorizeProjectDeletion(req: FastifyRequest): Promise<DeletionProof> {
  const input = confirmation.parse(req.body);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id }, select: { settings: true, twoFactorEnabled: true } });
  const required = settingsRecord(user.settings)[PROJECT_DELETE_GUARD] === true;
  if (required && !user.twoFactorEnabled) throw fail(409, 'Для удаления восстановите подключение аутентификатора.');
  if (required) await verifyDeletionTotp(req, input.code);
  return { confirmed: input.confirmed, twoFactorVerified: required };
}
export function assertDeletionProof(settings: unknown, proof?: DeletionProof) {
  if (proof && settingsRecord(settings)[PROJECT_DELETE_GUARD] === true && !proof.twoFactorVerified) {
    throw fail(403, 'Дополнительное подтверждение удаления обязательно.');
  }
}
