import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getProjectAccess } from '../lib/access.js';
import { prisma } from '../lib/prisma.js';
import { settingsRecord } from '../lib/universe.js';

export const DEFAULT_CURRENCY_SYSTEM = 'default';
const nameSchema = z.string().trim().min(1).max(80);
const storedSchema = z.array(z.object({
  id: z.uuid(),
  name: nameSchema,
  codes: z.array(z.string()),
}));
type CurrencySystems = z.infer<typeof storedSchema>;

export function readCurrencySystems(settings: unknown): CurrencySystems {
  return storedSchema.safeParse(settingsRecord(settings).economyCurrencySystems).data ?? [];
}

export function systemOf(systems: CurrencySystems, code: string) {
  return systems.find((system) => system.codes.includes(code))?.id ?? DEFAULT_CURRENCY_SYSTEM;
}

export async function writeCurrencySystems(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>, projectId: string, systems: CurrencySystems,
) {
  await tx.$executeRaw`
    UPDATE projects
    SET settings = jsonb_set(settings, '{economyCurrencySystems}', ${JSON.stringify(systems)}::jsonb), "updatedAt" = NOW()
    WHERE id = ${projectId}
  `;
}

export async function lockCurrencyProject(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, projectId: string) {
  const [project] = await tx.$queryRaw<Array<{ settings: unknown }>>`
    SELECT settings FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE
  `;
  return project;
}

export function economyCurrencySystemsRoutes(app: FastifyInstance) {
  const path = '/api/projects/:projectId/economy/currency-systems';
  app.get<{ Params: { projectId: string } }>(path, async (req, reply) => {
    app.requireAuth(req);
    const { projectId } = req.params;
    if (!await getProjectAccess(projectId, req.user!.id)) {
      return reply.status(404).send({ error: 'Проект не найден' });
    }
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { settings: true } });
    return { systems: readCurrencySystems(project?.settings) };
  });

  app.route<{ Params: { projectId: string; systemId?: string } }>({
    method: ['POST', 'PATCH'],
    url: path + '/:systemId?',
    async handler(req, reply) {
      app.requireAuth(req);
      const { projectId, systemId } = req.params;
      const access = await getProjectAccess(projectId, req.user!.id);
      if (!access) return reply.status(404).send({ error: 'Проект не найден' });
      if (access === 'viewer') return reply.status(403).send({ error: 'Недостаточно прав' });
      if ((req.method === 'POST') === Boolean(systemId)) {
        return reply.status(400).send({ error: 'Укажите валютную систему при редактировании' });
      }
      const { name } = z.object({ name: nameSchema }).parse(req.body);
      const result = await prisma.$transaction(async (tx) => {
        const project = await lockCurrencyProject(tx, projectId);
        if (!project) return { error: 'Проект не найден', status: 404 } as const;
        const systems = readCurrencySystems(project.settings);
        const selected = systems.find((system) => system.id === systemId);
        if (systemId && !selected) return { error: 'Валютная система не найдена', status: 404 } as const;
        if (systems.some((system) => system.id !== systemId && system.name.toLowerCase() === name.toLowerCase())) {
          return { error: 'Валютная система с таким названием уже существует', status: 409 } as const;
        }
        const system = selected ?? { id: randomUUID(), name, codes: [] };
        system.name = name;
        await writeCurrencySystems(tx, projectId, selected ? systems : [...systems, system]);
        return { system };
      });
      if ('error' in result) return reply.status(result.status!).send({ error: result.error });
      return reply.status(systemId ? 200 : 201).send(result);
    },
  });
}
