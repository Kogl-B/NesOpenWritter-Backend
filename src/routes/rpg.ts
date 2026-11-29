import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getProjectAccess } from '../lib/access.js';
import { prisma } from '../lib/prisma.js';
import { settingsRecord } from '../lib/universe.js';

type Scope = { projectId: string; characterId: string };
type PointReader = Pick<typeof prisma, 'character' | 'project' | 'calculator' | 'characterLedger' | 'rpgPointAllocation'>;

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(settingsRecord) : [];
}

async function loadPoints(db: PointReader, { projectId, characterId }: Scope) {
  const [character, project, levelCalculator, allocationRows] = await Promise.all([
    db.character.findFirst({ where: { id: characterId, projectId }, select: { id: true } }),
    db.project.findUnique({ where: { id: projectId }, select: { settings: true } }),
    db.calculator.findUnique({
      where: { projectId_key: { projectId, key: 'lvl' } },
      select: { id: true },
    }),
    db.rpgPointAllocation.findMany({
      where: { characterId, calculator: { projectId } },
      select: { points: true, calculator: { select: { key: true } } },
    }),
  ]);
  if (!character || !project) return null;
  const modules = rows(settingsRecord(project.settings).systemModules);
  const rpg = modules.find((module) => module.id === 'rpg');
  const traits = modules.find((module) => module.id === 'rpgTraits')
    ?? modules.find((module) => module.id === 'rpgStats' && rows(module.params).length > 0);
  const levelParam = rows(rpg?.params).find((param) => param.key === 'lvl');
  const initialLevel = typeof levelParam?.base === 'number' && Number.isFinite(levelParam.base) ? levelParam.base : 1;
  const sum = levelCalculator ? await db.characterLedger.aggregate({
    where: { projectId, characterId, calculatorId: levelCalculator.id },
    _sum: { delta: true },
  }) : null;
  const level = Math.max(0, Math.min(2_147_483_647, Math.floor(initialLevel + (sum?._sum.delta ?? 0))));
  const spent = allocationRows.reduce((total, row) => total + row.points, 0);
  const allocations = Object.fromEntries(allocationRows.map((row) => [row.calculator.key, row.points]));
  return {
    state: { level, available: Math.max(0, level - spent), allocations },
    enabled: (rpg ? rpg.enabled === true : !!levelCalculator) && traits?.enabled === true,
    traitKeys: rows(traits?.params).map((param) => param.key),
  };
}

export const rpgRoutes: FastifyPluginAsync = async (app) => {
  const path = '/api/projects/:projectId/rpg/characters/:characterId/points';
  app.get<{ Params: Scope }>(path, async (req, reply) => {
    app.requireAuth(req);
    if (!await getProjectAccess(req.params.projectId, req.user!.id)) {
      return reply.status(404).send({ error: 'Проект не найден' });
    }
    const result = await loadPoints(prisma, req.params);
    if (!result) return reply.status(404).send({ error: 'Персонаж не найден' });
    return result.state;
  });

  app.put<{ Params: Scope & { key: string } }>(path + '/:key', async (req, reply) => {
    app.requireAuth(req);
    const { projectId, characterId, key } = req.params;
    const role = await getProjectAccess(projectId, req.user!.id);
    if (!role) return reply.status(404).send({ error: 'Проект не найден' });
    if (role === 'viewer') return reply.status(403).send({ error: 'Недостаточно прав' });
    const { points } = z.object({ points: z.number().int().positive().max(2_147_483_647) }).parse(req.body);
    const result = await prisma.$transaction(async (tx) => {
      const [character] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM characters WHERE id = ${characterId} AND "projectId" = ${projectId} FOR UPDATE
      `;
      if (!character) return { status: 404, error: 'Персонаж не найден' } as const;
      const current = await loadPoints(tx, { projectId, characterId });
      if (!current) return { status: 404, error: 'Персонаж не найден' } as const;
      if (!current.enabled || !current.traitKeys.includes(key)) {
        return { status: 400, error: 'Выберите характеристику в активном модуле РПГ' } as const;
      }
      const before = Object.hasOwn(current.state.allocations, key) ? current.state.allocations[key]! : 0;
      const extra = points - before;
      if (extra < 0) return { status: 409, error: 'Распределение изменилось. Обновите очки персонажа' } as const;
      if (!extra) return { state: current.state };
      if (extra > current.state.available) return { status: 409, error: 'Свободных очков недостаточно' } as const;

      const calculator = await tx.calculator.findUnique({
        where: { projectId_key: { projectId, key } },
        select: { id: true, kind: true },
      });
      if (calculator?.kind !== 'meter') return { status: 400, error: 'Характеристика не найдена' } as const;
      await tx.rpgPointAllocation.upsert({
        where: { characterId_calculatorId: { characterId, calculatorId: calculator.id } },
        create: { characterId, calculatorId: calculator.id, points },
        update: { points },
      });
      return { state: {
        ...current.state,
        available: current.state.available - extra,
        allocations: { ...current.state.allocations, [key]: points },
      } };
    });
    if ('error' in result) return reply.status(result.status!).send({ error: result.error });
    return result.state;
  });
};
