import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { getProjectAccess } from '../lib/access.js';
import {
  DEFAULT_CURRENCY_SYSTEM, lockCurrencyProject, readCurrencySystems, systemOf, writeCurrencySystems,
} from './economyCurrencySystems.js';

export const factionNameSelect = { faction: { select: { id: true, value: true } } } as const;

const defaults: Record<string, string> = { zm: 'зм', sm: 'см', mm: 'мм' };
const coinCode = z.string().regex(/^[\p{L}\p{N}_]{1,10}$/u);
const coinInput = z.object({
  name: z.string().trim().min(1).max(100),
  unit: z.string().trim().max(16).nullable().optional(),
  symbol: z.string().trim().max(10).nullable().optional(),
  perBase: z.number().finite().positive().nullable().optional(),
  base: z.boolean().optional(),
  systemId: z.union([z.literal(DEFAULT_CURRENCY_SYSTEM), z.uuid()]).optional(),
  seniorRate: z.object({ code: coinCode, value: z.number().finite().positive().nullable() }).optional(),
  factionId: z.string().min(1).nullable().optional(),
  factionName: z.string().trim().min(1).max(200).nullable().optional(),
  createOnly: z.boolean().optional(),
});

export function economyCoinsRoutes(app: FastifyInstance) {
  app.put<{ Params: { projectId: string; code: string } }>(
    '/api/projects/:projectId/economy/coins/:code',
    async (req, reply) => {
      app.requireAuth(req);
      const { projectId } = req.params;
      const access = await getProjectAccess(projectId, req.user!.id);
      if (!access) return reply.status(404).send({ error: 'Проект не найден' });
      if (access === 'viewer') return reply.status(403).send({ error: 'Недостаточно прав' });
      const key = coinCode.parse(req.params.code).toLowerCase();
      const code = key.toUpperCase();
      const input = coinInput.parse(req.body);
      const result = await prisma.$transaction(async (tx) => {
        // Одновременно может сохраняться несколько карточек валют одного мира.
        const project = await lockCurrencyProject(tx, projectId);
        if (!project) return { error: 'Проект не найден', status: 404 } as const;
        const systems = readCurrencySystems(project.settings);
        const currentSystem = systemOf(systems, code);
        const nextSystem = input.systemId ?? currentSystem;
        const target = systems.find((system) => system.id === nextSystem);
        if (nextSystem !== DEFAULT_CURRENCY_SYSTEM && !target) {
          return { error: 'Валютная система не найдена', status: 400 } as const;
        }
        const where = { projectId_key: { projectId, key } };
        const [calc, existing] = await Promise.all([
          tx.calculator.findUnique({ where }),
          tx.currency.findUnique({ where: { projectId_code: { projectId, code } } }),
        ]);
        if ((calc && calc.kind !== 'money') || (input.createOnly && (calc || existing || Object.hasOwn(defaults, key)))) {
          return { error: 'Код уже используется в системе проекта', status: 409 } as const;
        }
        if (!input.createOnly && !calc && !existing && !Object.hasOwn(defaults, key)) {
          return { error: 'Валюта не найдена', status: 404 } as const;
        }
        if (input.factionId) {
          const faction = await tx.dictionaryEntry.findFirst({
            where: {
              id: input.factionId,
              kind: 'faction',
              OR: [{ projectId }, { projectId: null, userId: req.user!.id }],
            },
          });
          if (!faction) return { error: 'Фракция не найдена', status: 400 } as const;
        } else if (input.factionName) {
          const groups = await tx.character.findMany({
            where: { projectId, faction: { not: null } },
            distinct: ['faction'],
            select: { faction: true },
          });
          if (!groups.some((group) => group.faction?.trim() === input.factionName)) {
            return { error: 'Фракция не найдена', status: 400 } as const;
          }
        }
        const rate = existing?.exchangeRate;
        const exchangeRate = rate && typeof rate === 'object' && !Array.isArray(rate) ? { ...rate } : {};
        if (input.seniorRate) {
          const seniorKey = input.seniorRate.code.toLowerCase();
          const seniorCode = seniorKey.toUpperCase();
          if (seniorCode === code) return { error: 'Выберите другую валюту', status: 400 } as const;
          if (systemOf(systems, seniorCode) !== nextSystem) {
            return { error: 'Номиналы должны принадлежать одной валютной системе', status: 400 } as const;
          }
          if (!Object.hasOwn(defaults, seniorKey)) {
            const [seniorCoin, seniorCalc] = await Promise.all([
              tx.currency.count({ where: { projectId, code: seniorCode } }),
              tx.calculator.count({ where: { projectId, key: seniorKey, kind: 'money' } }),
            ]);
            if (!seniorCoin && !seniorCalc) return { error: 'Старшая валюта не найдена', status: 400 } as const;
          }
          // Ноль означает «курс очищен» и имеет приоритет над прежним курсом к базовой валюте.
          exchangeRate[`senior:${seniorCode}`] = input.seniorRate.value ?? 0;
        }
        if (input.perBase === null) delete exchangeRate.perBase;
        else if (input.perBase !== undefined) exchangeRate.perBase = input.perBase;
        if (input.base) {
          exchangeRate.base = 1;
          await tx.$executeRaw`
            UPDATE currencies SET "exchangeRate" = "exchangeRate" - 'base', "updatedAt" = NOW()
            WHERE "projectId" = ${projectId} AND code <> ${code} AND "exchangeRate" @> '{"base": 1}'::jsonb
          `;
        } else if (input.base === false) {
          delete exchangeRate.base;
        }
        const name = input.name;
        await tx.calculator.upsert({
          where,
          create: { projectId, key, kind: 'money', name, unit: input.unit === undefined ? defaults[key] ?? null : input.unit },
          update: { name, unit: input.unit },
        });
        const fields = {
          name,
          symbol: input.symbol,
          factionId: input.factionId,
          factionName: input.factionName,
          exchangeRate,
        };
        const currency = await tx.currency.upsert({
          where: { projectId_code: { projectId, code } },
          create: { projectId, code, ...fields },
          update: fields,
          include: factionNameSelect,
        });
        if (currentSystem !== nextSystem) {
          const previous = systems.find((system) => system.id === currentSystem);
          if (previous) previous.codes = previous.codes.filter((coin) => coin !== code);
          if (target) target.codes.push(code);
          await writeCurrencySystems(tx, projectId, systems);
        }
        return { currency };
      });
      if ('error' in result) return reply.status(result.status!).send({ error: result.error });
      return result;
    },
  );
  app.delete<{ Params: { projectId: string; code: string } }>(
    '/api/projects/:projectId/economy/coins/:code',
    async (req, reply) => {
      app.requireAuth(req);
      const { projectId } = req.params;
      const access = await getProjectAccess(projectId, req.user!.id);
      if (!access) return reply.status(404).send({ error: 'Проект не найден' });
      if (access === 'viewer') return reply.status(403).send({ error: 'Недостаточно прав' });
      const key = req.params.code.toLowerCase();
      if (Object.hasOwn(defaults, key)) return reply.status(400).send({ error: 'Стандартную валюту можно скрыть в листе' });
      const outcome = await prisma.$transaction(async (tx) => {
        const project = await lockCurrencyProject(tx, projectId);
        if (!project) return 404;
        const [currency, calc] = await Promise.all([
          tx.currency.findUnique({
            where: { projectId_code: { projectId, code: key.toUpperCase() } },
            include: { _count: { select: { resources: true } } },
          }),
          tx.calculator.findUnique({
            where: { projectId_key: { projectId, key } },
            include: { _count: { select: { entries: true } } },
          }),
        ]);
        if (!currency && calc?.kind !== 'money') return 404;
        if (currency?._count.resources || (calc?.kind === 'money' && calc._count.entries)) return 409;
        if (currency) await tx.currency.delete({ where: { id: currency.id } });
        if (calc?.kind === 'money') await tx.calculator.delete({ where: { id: calc.id } });
        const systems = readCurrencySystems(project.settings);
        const code = key.toUpperCase();
        const system = systems.find((row) => row.codes.includes(code));
        if (system) {
          system.codes = system.codes.filter((coin) => coin !== code);
          await writeCurrencySystems(tx, projectId, systems);
        }
        return 204;
      });
      if (outcome === 404) return reply.status(404).send({ error: 'Валюта не найдена' });
      if (outcome === 409) return reply.status(409).send({ error: 'Валюта используется в рукописи или в ценах ресурсов' });
      return reply.status(204).send();
    },
  );
}
