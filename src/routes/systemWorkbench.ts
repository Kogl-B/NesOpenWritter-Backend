import {normalizeSystemPages} from '../lib/systemPages.js';
import { guardSystemJournal } from '../lib/systemJournalGuard.js';
import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { getProjectAccess } from "../lib/access.js";
import { universeProjectId } from "../lib/universe.js";
import { captureError } from "../lib/sentry.js";
import {
  SHEET_SCHEMA,
  effectSchema,
  record,
  characterTemplate,
  inheritTemplate,
  narrativeOrder,
  activeEffectsAt,
} from "../lib/systemWorkbench.js";
const systemSettings = (value: unknown) => {
  const s = record(value);
  return {
    systemModules: s.systemModules ?? [],
    systemPages:s.systemPages??undefined,
    systemWorldMinute: s.systemWorldMinute ?? 0,
    systemCurrentChapterId: s.systemCurrentChapterId ?? null,
    systemCurrentEventId: s.systemCurrentEventId ?? null,
    rpgGear: s.rpgGear ?? {},
  };
};
const json = (v: unknown) =>
  JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;
type Scope = { projectId: string };
const cleanCalculators = (rows: any[]) =>
  rows.map(({ key, name, kind, unit }) => ({ key, name, kind, unit }));
const templateKind = (kind: string) => "system-workbench-" + kind;

export async function readLiveEffects(projectId: string, characterId: string) {
  const [character, project] = await Promise.all([
    prisma.character.findFirst({
      where: { id: characterId, projectId },
      select: { metadata: true },
    }),
    prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { settings: true },
    }),
  ]);
  if (!character)
    throw Object.assign(new Error("Персонаж не найден"), { statusCode: 404 });
  const parsed = z
      .array(effectSchema)
      .safeParse(record(character.metadata).systemEffects ?? []),
    minute = Number(record(project.settings).systemWorldMinute) || 0;
  const settings = record(project.settings);
  if (!settings.systemCurrentChapterId && !settings.systemCurrentEventId)
    return activeEffectsAt(parsed.success ? parsed.data : [], { minute });
  const books = await prisma.project.findMany({
    where: { OR: [{ id: projectId }, { universeId: projectId }] },
    select: { id: true },
  });
  const [chapters, events] = await Promise.all([
    prisma.chapter.findMany({
      where: { projectId: { in: books.map((b) => b.id) } },
      select: { id: true, parentId: true, projectId: true, orderIndex: true },
    }),
    prisma.timelineEvent.findMany({
      where: { projectId },
      select: { id: true },
      orderBy: { atNumeric: "asc" },
    }),
  ]);
  return activeEffectsAt(parsed.success ? parsed.data : [], {
    minute,
    chapterId: settings.systemCurrentChapterId,
    chapterIds: narrativeOrder(chapters),
    eventId: settings.systemCurrentEventId,
    eventIds: events.map((e) => e.id),
  });
}
export async function sheetContext(
  projectId: string,
  characterId: string,
  cut?: { chapterId?: string; eventId?: string },
) {
  const project = await prisma.project.findUniqueOrThrow({
    where: { id: projectId },
  });
  const character = await prisma.character.findFirst({
    where: { id: characterId, projectId },
    select: {
      id: true,
      name: true,
      portraitPath: true,
      status: true,
      metadata: true,
    },
  });
  if (!character)
    throw Object.assign(new Error("Персонаж не найден"), { statusCode: 404 });
  const books = await prisma.project.findMany({
    where: { OR: [{ id: projectId }, { universeId: projectId }] },
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" },
  });
  const projectIds = books.map((b) => b.id);
  const [calculators, chapters, events, ledger, allocations, inventory] =
    await Promise.all([
      prisma.calculator.findMany({ where: { projectId } }),
      prisma.chapter.findMany({
        where: { projectId: { in: projectIds } },
        select: {
          id: true,
          title: true,
          parentId: true,
          projectId: true,
          orderIndex: true,
          eventId: true,
        },
        orderBy: [{ orderIndex: "asc" }, { id: "asc" }],
      }),
      prisma.timelineEvent.findMany({
        where: { projectId },
        select: { id: true, name: true, atNumeric: true },
        orderBy: { atNumeric: "asc" },
      }),
      prisma.characterLedger.findMany({
        where: { projectId, characterId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 200,
        include: {
          calculator: { select: { key: true, name: true } },
          chapter: { select: { id: true, title: true, eventId: true } },
        },
      }),
      prisma.rpgPointAllocation.findMany({
        where: { characterId, calculator: { projectId } },
        select: { points: true, calculator: { select: { key: true } } },
      }),
      prisma.item.findMany({
        where: { projectId, currentOwnerId: characterId },
        select: { id: true, name: true },
      }),
    ]);
  const order = narrativeOrder(chapters),
    target = cut?.chapterId;
  if (target && !order.includes(target))
    throw Object.assign(new Error("Глава не найдена"), { statusCode: 404 });
  const event = cut?.eventId
    ? events.find((e) => e.id === cut.eventId)
    : undefined;
  if (cut?.eventId && event && event.atNumeric === null)
    throw Object.assign(
      new Error(
        "У события не задано время. Выберите сохранённую версию листа или укажите время события.",
      ),
      { statusCode: 422 },
    );
  if (cut?.eventId && !event)
    throw Object.assign(new Error("Событие не найдено"), { statusCode: 404 });
  const eligible = new Set(
    target
      ? order.slice(0, order.indexOf(target) + 1)
      : event
        ? chapters
            .filter(
              (c) =>
                c.eventId &&
                events.some(
                  (e) =>
                    e.id === c.eventId &&
                    e.atNumeric != null &&
                    event.atNumeric != null &&
                    e.atNumeric <= event.atNumeric,
                ),
            )
            .map((c) => c.id)
        : order,
  );
  const history = ledger.filter(
    (row) =>
      !cut ||
      (!target && !event) ||
      (!!row.chapterId && eligible.has(row.chapterId)),
  );
  const totals = await prisma.characterLedger.groupBy({
    by: ["calculatorId"],
    where: {
      projectId,
      characterId,
      ...(cut && (target || event) ? { chapterId: { in: [...eligible] } } : {}),
    },
    _sum: { delta: true },
  });
  const sums = new Map(
    totals.map((row) => [row.calculatorId, row._sum.delta ?? 0]),
  );
  const metadata = record(character.metadata),
    allEffects = z.array(effectSchema).safeParse(metadata.systemEffects ?? []);
  const effects = allEffects.success ? allEffects.data : [];
  const minute = Number(record(project.settings).systemWorldMinute) || 0;
  const activeEffects = activeEffectsAt(effects, {
    minute,
    chapterId: target ?? record(project.settings).systemCurrentChapterId,
    chapterIds: order,
    eventId: event?.id ?? record(project.settings).systemCurrentEventId,
    eventIds: events.map((e) => e.id),
  });
  return {
    schema: SHEET_SCHEMA,
    character: { ...character, metadata: { systemEffects: effects } },
    settings: systemSettings(project.settings),
    calculators,
    balances: calculators.map((c, index) => ({
      ...c,
      balance: sums.get(c.id) ?? 0,
      ...(index === 0 ? { effects: activeEffects } : {}),
    })),
    allocations: Object.fromEntries(
      allocations.map((a) => [a.calculator.key, a.points]),
    ),
    inventory,
    effects,
    activeEffects,
    minute,
    history,
    chapters,
    events,
    books,
    provenance: cut ? "reconstructed" : "current",
    warning: cut
      ? "Восстановлено по объявлениям. Формулы, вложенные очки и инвентарь взяты из текущего состояния. Для точной версии выберите сохранённый снимок."
      : null,
  };
}
export async function captureSheet(
  projectId: string,
  characterId: string,
  label: string,
  source?: { chapterId?: string; eventId?: string },
) {
  const state = await sheetContext(projectId, characterId, source);
  const eventId =
    source?.eventId ??
    state.chapters.find((c) => c.id === source?.chapterId)?.eventId ??
    null;
  return prisma.worldSnapshot.create({
    data: {
      projectId,
      eventId,
      name: label,
      description: "История листа персонажа",
      state: json({
        ...state,
        provenance: "snapshot",
        warning: source ? state.warning : null,
        source: { ...source, eventId },
        characterId,
      }),
    },
  });
}
/** One compact project revision, rather than N duplicated snapshots and N sets of queries. */
async function captureProjectSheets(projectId: string, label: string) {
  const [
    project,
    calculators,
    characters,
    sums,
    allocations,
    inventory,
    books,
  ] = await Promise.all([
    prisma.project.findUniqueOrThrow({ where: { id: projectId } }),
    prisma.calculator.findMany({ where: { projectId } }),
    prisma.character.findMany({
      where: { projectId },
      select: { id: true, name: true, portraitPath: true, metadata: true },
    }),
    prisma.characterLedger.groupBy({
      by: ["characterId", "calculatorId"],
      where: { projectId },
      _sum: { delta: true },
    }),
    prisma.rpgPointAllocation.findMany({
      where: { calculator: { projectId } },
      select: {
        characterId: true,
        points: true,
        calculator: { select: { key: true } },
      },
    }),
    prisma.item.findMany({
      where: { projectId, currentOwnerId: { not: null } },
      select: { id: true, name: true, currentOwnerId: true },
    }),
    prisma.project.findMany({
      where: { OR: [{ id: projectId }, { universeId: projectId }] },
      select: { id: true, name: true },
    }),
  ]);
  const [chapters, events] = await Promise.all([
    prisma.chapter.findMany({
      where: { projectId: { in: books.map((b) => b.id) } },
      select: {
        id: true,
        title: true,
        parentId: true,
        projectId: true,
        orderIndex: true,
        eventId: true,
      },
    }),
    prisma.timelineEvent.findMany({
      where: { projectId },
      select: { id: true, name: true, atNumeric: true },
    }),
  ]);
  const minute = Number(record(project.settings).systemWorldMinute) || 0,
    byCharacter: Record<string, unknown> = {};
  for (const c of characters) {
    const parsed = z
        .array(effectSchema)
        .safeParse(record(c.metadata).systemEffects ?? []),
      effects = parsed.success ? parsed.data : [],
      activeEffects = activeEffectsAt(effects, {
        minute,
        chapterId: record(project.settings).systemCurrentChapterId,
        chapterIds: narrativeOrder(chapters),
        eventId: record(project.settings).systemCurrentEventId,
        eventIds: events.map((e) => e.id),
      });
    const balances = calculators.map((calc, index) => ({
      key: calc.key,
      balance:
        sums.find((s) => s.characterId === c.id && s.calculatorId === calc.id)
          ?._sum.delta ?? 0,
      ...(index === 0 ? { effects: activeEffects } : {}),
    }));
    byCharacter[c.id] = {
      character: {
        id: c.id,
        name: c.name,
        portraitPath: c.portraitPath,
        metadata: {},
      },
      balances,
      effects,
      activeEffects,
      allocations: Object.fromEntries(
        allocations
          .filter((a) => a.characterId === c.id)
          .map((a) => [a.calculator.key, a.points]),
      ),
      inventory: inventory
        .filter((i) => i.currentOwnerId === c.id)
        .map(({ id, name }) => ({ id, name })),
    };
  }
  return prisma.worldSnapshot.create({
    data: {
      projectId,
      name: label,
      description: "История листа персонажа",
      state: json({
        schema: SHEET_SCHEMA,
        characterId: "*",
        characters: byCharacter,
        common: {
          schema: SHEET_SCHEMA,
          settings: systemSettings(project.settings),
          calculators,
          chapters,
          events,
          books,
          minute,
          history: [],
          provenance: "snapshot",
          warning: null,
        },
      }),
    },
  });
}
function savedContext(state: Record<string, any>, characterId: string) {
  if (state.characterId !== "*") return state;
  const common = record(state.common),
    own = record(record(state.characters)[characterId]);
  return {
    ...common,
    ...own,
    characterId,
    balances: (own.balances ?? []).map((row: any) => ({
      ...common.calculators.find((c: any) => c.key === row.key),
      ...row,
    })),
  };
}
async function ensureCalculators(projectId: string, rows: any[], db:Pick<typeof prisma,'calculator'>=prisma) {
  for (const row of rows) {
    const existing = await db.calculator.findUnique({
      where: { projectId_key: { projectId, key: row.key } },
    });
    if (existing && existing.kind !== row.kind)
      throw Object.assign(
        new Error(`Код ${row.key} занят параметром другого вида`),
        { statusCode: 409 },
      );
  }
  await db.calculator.createMany({
    data: rows.map((row) => ({
      projectId,
      key: row.key,
      name: row.name,
      kind: row.kind,
      unit: row.unit ?? null,
    })),
    skipDuplicates: true,
  });
}
export async function systemWorkbenchRoutes(app: FastifyInstance) {
  const path = "/api/projects/:projectId/system-workbench";
  app.addHook("preHandler", async (req, reply) => {
    if (!req.url.includes("/system-workbench")) return;
    app.requireAuth(req);
    const p = req.params as Scope;
    const role = await getProjectAccess(p.projectId, req.user!.id);
    if (!role) return reply.status(404).send({ error: "Проект не найден" });
    if (req.method !== "GET" && role === "viewer")
      return reply.status(403).send({ error: "Недостаточно прав" });
  });
  app.get<{ Params: Scope }>(path + "/context", async (req) => {
    const q = z
      .object({
        characterId: z.string().min(1),
        chapterId: z.string().optional(),
        eventId: z.string().optional(),
        snapshotId: z.string().optional(),
      })
      .parse(req.query);
    if (q.snapshotId) {
      const s = await prisma.worldSnapshot.findFirst({
        where: { id: q.snapshotId, projectId: req.params.projectId },
      });
      const state = record(s?.state);
      if (
        state.schema !== SHEET_SCHEMA ||
        (state.characterId !== q.characterId &&
          !record(state.characters)[q.characterId])
      )
        throw Object.assign(new Error("Снимок не найден"), { statusCode: 404 });
      return { context: savedContext(state, q.characterId) };
    }
    if (q.chapterId || q.eventId) {
      const saved = await prisma.worldSnapshot.findFirst({
        where: {
          projectId: req.params.projectId,
          AND: [
            { state: { path: ["schema"], equals: SHEET_SCHEMA } },
            { state: { path: ["characterId"], equals: q.characterId } },
            {
              state: {
                path: ["source", q.chapterId ? "chapterId" : "eventId"],
                equals: q.chapterId ?? q.eventId,
              },
            },
          ],
        },
        orderBy: { createdAt: "desc" },
      });
      if (saved) return { context: saved.state };
    }
    return {
      context: await sheetContext(
        req.params.projectId,
        q.characterId,
        q.chapterId || q.eventId
          ? { chapterId: q.chapterId, eventId: q.eventId }
          : undefined,
      ),
    };
  });
  app.get<{ Params: Scope }>(path + "/history", async (req) => {
    const q = z
      .object({
        characterId: z.string(),
        before: z.string().datetime().optional(),
        beforeId: z.string().optional(),
      })
      .parse(req.query);
    const history = await prisma.$queryRaw<
      Array<{
        id: string;
        name: string;
        eventId: string | null;
        createdAt: Date;
        chapterId: string | null;
      }>
    >`SELECT id,name,"eventId","createdAt",state->'source'->>'chapterId' AS "chapterId" FROM world_snapshots WHERE "projectId"=${req.params.projectId} AND state->>'schema'=${SHEET_SCHEMA} AND (state->>'characterId'=${q.characterId} OR (state->>'characterId'='*' AND (state->'characters') ? ${q.characterId})) AND (${!q.before} OR ("createdAt",id)<(${q.before ? new Date(q.before) : new Date(0)},${q.beforeId ?? ""})) ORDER BY "createdAt" DESC,id DESC LIMIT 200`;
    return { history };
  });
  app.post<{ Params: Scope }>(path + "/history", async (req) => {
    const q = z
      .object({
        characterId: z.string(),
        label: z.string().trim().min(1).max(120),
        chapterId: z.string().optional(),
        eventId: z.string().optional(),
        snapshotId: z.string().optional(),
      })
      .parse(req.body);
    if (
      !(await prisma.character.findFirst({
        where: { id: q.characterId, projectId: req.params.projectId },
        select: { id: true },
      }))
    )
      throw Object.assign(new Error("Персонаж не найден"), { statusCode: 404 });
    if (q.snapshotId || q.chapterId || q.eventId) {
      const saved = await prisma.worldSnapshot.findFirst({
        where: {
          projectId: req.params.projectId,
          ...(q.snapshotId
            ? { id: q.snapshotId }
            : {
                AND: [
                  { state: { path: ["schema"], equals: SHEET_SCHEMA } },
                  { state: { path: ["characterId"], equals: q.characterId } },
                  {
                    state: {
                      path: ["source", q.chapterId ? "chapterId" : "eventId"],
                      equals: q.chapterId ?? q.eventId,
                    },
                  },
                ],
              }),
        },
        orderBy: { createdAt: "desc" },
      });
      const state = record(saved?.state);
      if (
        saved &&
        state.schema === SHEET_SCHEMA &&
        (state.characterId === q.characterId ||
          record(state.characters)[q.characterId])
      )
        return {
          snapshot: await prisma.worldSnapshot.create({
            data: {
              projectId: req.params.projectId,
              eventId: saved.eventId,
              name: q.label,
              description: "История листа персонажа",
              state: json({
                ...savedContext(state, q.characterId),
                snapshotOriginId: saved.id,
              }),
            },
          }),
        };
      if (q.snapshotId)
        throw Object.assign(new Error("Снимок не найден"), { statusCode: 404 });
    }
    return {
      snapshot: await captureSheet(
        req.params.projectId,
        q.characterId,
        q.label,
        q.chapterId || q.eventId
          ? { chapterId: q.chapterId, eventId: q.eventId }
          : undefined,
      ),
    };
  });
  app.post<{ Params: Scope }>(path + "/layout", async (req) => {
    const q = z
      .object({
        systemModules: z.array(z.record(z.string(), z.unknown())).max(500),
        systemPages:z.array(z.object({id:z.string().min(1).max(100),name:z.string().trim().min(1).max(80),moduleIds:z.array(z.string()).max(500)})).max(100).optional(),
        minute: z.number().finite().optional(),
        currentChapterId: z.string().nullable().optional(),
        currentEventId: z.string().nullable().optional(),
      })
      .parse(req.body);
    const project = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM projects WHERE id=${req.params.projectId} FOR UPDATE`;
      const p = await tx.project.findUniqueOrThrow({
        where: { id: req.params.projectId },
      });
      return tx.project.update({
        where: { id: p.id },
        data: {
          settings: json({
            ...record(p.settings),
            systemModules: q.systemModules,
            systemPages:normalizeSystemPages(q.systemPages??record(p.settings).systemPages,q.systemModules.filter(m=>!m.parentId).map(m=>String(m.id))),
            ...(q.minute !== undefined ? { systemWorldMinute: q.minute } : {}),
            ...(q.currentChapterId !== undefined
              ? { systemCurrentChapterId: q.currentChapterId }
              : {}),
            ...(q.currentEventId !== undefined
              ? { systemCurrentEventId: q.currentEventId }
              : {}),
          }),
        },
      });
    });
    return { project };
  });
  app.put<{ Params: Scope & { characterId: string } }>(
    path + "/characters/:characterId/effects",
    async (req) => {
      const q = z
        .object({ effects: z.array(effectSchema).max(200) })
        .parse(req.body);
      const p = req.params;
      const c = await prisma.character.findFirst({
        where: { id: p.characterId, projectId: p.projectId },
      });
      if (!c)
        throw Object.assign(new Error("Персонаж не найден"), {
          statusCode: 404,
        });
      const ctx = await sheetContext(p.projectId, c.id);
      const keys = new Set(ctx.calculators.map((c) => c.key));
      for (const e of q.effects) {
        if (!keys.has(e.key))
          throw Object.assign(new Error("Параметр эффекта не найден"), {
            statusCode: 400,
          });
        for (const id of [e.startChapterId, e.endChapterId])
          if (id && !ctx.chapters.some((c) => c.id === id))
            throw Object.assign(new Error("Глава не найдена"), {
              statusCode: 400,
            });
        for (const id of [e.startEventId, e.endEventId])
          if (id && !ctx.events.some((c) => c.id === id))
            throw Object.assign(new Error("Событие не найдено"), {
              statusCode: 400,
            });
      }
      const character = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM characters WHERE id=${c.id} FOR UPDATE`;
        const current = await tx.character.findUniqueOrThrow({
          where: { id: c.id },
        });
        return tx.character.update({
          where: { id: c.id },
          data: {
            metadata: json({
              ...record(current.metadata),
              systemEffects: q.effects,
            }),
          },
        });
      });
      return { character };
    },
  );
  app.post<{ Params: Scope }>(path + "/copy-character", async (req) => {
    const q = z
      .object({
        characterId: z.string(),
        name: z.string().trim().min(1).max(120).optional(),
      })
      .parse(req.body);
    const c = await prisma.character.findFirst({
      where: { id: q.characterId, projectId: req.params.projectId },
    });
    if (!c)
      throw Object.assign(new Error("Персонаж не найден"), { statusCode: 404 });
    return {
      character: await prisma.character.create({
        data: {
          ...characterTemplate(c),
          name: q.name ?? c.name + " — копия",
          projectId: c.projectId,
        } as Prisma.CharacterUncheckedCreateInput,
      }),
    };
  });
  app.post<{ Params: Scope }>(path + "/copy-system", async (req) => {
    const q = z
      .object({
        targetProjectId: z.string(),
        apply: z.boolean().default(false),
      })
      .parse(req.body);
    if (q.targetProjectId === req.params.projectId)
      throw Object.assign(new Error("Выберите другой проект"), {
        statusCode: 400,
      });
    const role = await getProjectAccess(q.targetProjectId, req.user!.id);
    if (!role || role === "viewer")
      throw Object.assign(new Error("Нет доступа к проекту назначения"), {
        statusCode: 403,
      });
    const source = await prisma.project.findUniqueOrThrow({
        where: { id: req.params.projectId },
      }),
      target = await prisma.project.findUniqueOrThrow({
        where: { id: q.targetProjectId },
      });
    const modules = record(source.settings).systemModules ?? [],
      calculators = await prisma.calculator.findMany({
        where: { projectId: source.id },
      });
    if (q.apply) {
      await prisma.$transaction(async tx=>{
        await tx.$executeRaw`SELECT id FROM projects WHERE id=${target.id} FOR UPDATE`;
        const current=await tx.project.findUniqueOrThrow({where:{id:target.id}});
        await ensureCalculators(target.id,calculators,tx);
        await tx.project.update({where:{id:target.id},data:{settings:json({...record(current.settings),systemModules:modules,systemPages:normalizeSystemPages(record(source.settings).systemPages,modules.filter((m:any)=>!m.parentId).map((m:any)=>m.id)),systemTemplate:null})}});
      });
    }
    return {
      preview: { parameters: calculators.length, modules: modules.length },
    };
  });
  app.get<{ Params: Scope }>(path + "/templates", async (req) => ({
    templates: await prisma.dictionaryEntry.findMany({
      where: {
        userId: req.user!.id,
        kind: { in: [templateKind("system"), templateKind("character")] },
      },
      orderBy: { createdAt: "desc" },
    }),
  }));
  app.post<{ Params: Scope }>(path + "/templates", async (req) => {
    const q = z
      .object({
        name: z.string().trim().min(1).max(120),
        kind: z.enum(["system", "character"]),
        characterId: z.string().optional(),
        templateId: z.string().optional(),
        expectedVersion: z.number().int().optional(),
      })
      .parse(req.body);
    const p = req.params;
    const data =
      q.kind === "system"
        ? await prisma.project
            .findUniqueOrThrow({ where: { id: p.projectId } })
            .then(async (project) => ({
              systemModules: record(project.settings).systemModules ?? [],
              systemPages:record(project.settings).systemPages,
              calculators: cleanCalculators(
                await prisma.calculator.findMany({
                  where: { projectId: p.projectId },
                }),
              ),
            }))
        : await prisma.character
            .findFirstOrThrow({
              where: { id: q.characterId ?? "", projectId: p.projectId },
            })
            .then(characterTemplate);
    if (q.templateId) {
      const existing = await prisma.dictionaryEntry.findFirst({
        where: {
          id: q.templateId,
          userId: req.user!.id,
          kind: templateKind(q.kind),
        },
      });
      if (!existing)
        throw Object.assign(new Error("Шаблон не найден"), { statusCode: 404 });
      const d = record(existing.details);
      if (q.expectedVersion !== d.version)
        throw Object.assign(new Error("Шаблон изменился. Обновите список."), {
          statusCode: 409,
        });
      const changed = await prisma.dictionaryEntry.updateMany({
        where: {
          id: existing.id,
          userId: req.user!.id,
          details: { equals: existing.details as Prisma.InputJsonValue },
        },
        data: {
          value: q.name,
          details: json({ version: (d.version ?? 1) + 1, data }),
        },
      });
      if (!changed.count)
        throw Object.assign(new Error("Шаблон изменился. Обновите список."), {
          statusCode: 409,
        });
      return {
        template: await prisma.dictionaryEntry.findUniqueOrThrow({
          where: { id: existing.id },
        }),
      };
    }
    return {
      template: await prisma.dictionaryEntry.create({
        data: {
          userId: req.user!.id,
          kind: templateKind(q.kind),
          value: q.name,
          details: json({ version: 1, data }),
        },
      }),
    };
  });
  app.delete<{ Params: Scope & { templateId: string } }>(
    path + "/templates/:templateId",
    async (req, reply) => {
      await prisma.dictionaryEntry.deleteMany({
        where: {
          id: req.params.templateId,
          userId: req.user!.id,
          kind: { in: [templateKind("system"), templateKind("character")] },
        },
      });
      return reply.status(204).send();
    },
  );
  app.post<{ Params: Scope }>(path + "/templates/apply", async (req) => {
    const q = z
      .object({
        templateId: z.string(),
        characterId: z.string().optional(),
        preview: z.boolean().default(true),
        expectedVersion: z.number().int().optional(),
      })
      .parse(req.body);
    const p = req.params;
    const template = await prisma.dictionaryEntry.findFirst({
      where: {
        id: q.templateId,
        userId: req.user!.id,
        kind: { in: [templateKind("system"), templateKind("character")] },
      },
    });
    if (!template)
      throw Object.assign(new Error("Шаблон не найден"), { statusCode: 404 });
    const details = record(template.details),
      data = record(details.data);
    if (
      !q.preview &&
      q.expectedVersion !== undefined &&
      q.expectedVersion !== details.version
    )
      throw Object.assign(
        new Error("Версия шаблона изменилась. Повторите просмотр изменений."),
        { statusCode: 409 },
      );
    if (template.kind === templateKind("system")) {
      const project = await prisma.project.findUniqueOrThrow({
          where: { id: p.projectId },
        }),
        settings = record(project.settings),
        binding = record(settings.systemTemplate);
      const current = {
        systemModules: settings.systemModules ?? [],
        systemPages:settings.systemPages,
        calculators: cleanCalculators(
          await prisma.calculator.findMany({
            where: { projectId: p.projectId },
          }),
        ),
      };
      const merged =
        binding.id === template.id
          ? inheritTemplate(current, binding.baseline, data)
          : { value: data, conflicts: [] };
      if (q.preview)
        return {
          preview: {
            kind: "system",
            name: template.value,
            version: details.version,
            conflicts: merged.conflicts,
            data: merged.value,
          },
        };
      const updated=await prisma.$transaction(async tx=>{
        await tx.$executeRaw`SELECT id FROM projects WHERE id=${p.projectId} FOR UPDATE`;
        const latest=await tx.project.findUniqueOrThrow({where:{id:p.projectId}}),latestSettings=record(latest.settings),latestBinding=record(latestSettings.systemTemplate);
        const latestCurrent={systemModules:latestSettings.systemModules??[],systemPages:latestSettings.systemPages,calculators:cleanCalculators(await tx.calculator.findMany({where:{projectId:p.projectId}}))};
        const final=latestBinding.id===template.id?inheritTemplate(latestCurrent,latestBinding.baseline,data).value:data;
        await ensureCalculators(p.projectId,record(final).calculators??[],tx);
        return tx.project.update({where:{id:p.projectId},data:{settings:json({...latestSettings,systemModules:record(final).systemModules,systemPages:normalizeSystemPages(record(final).systemPages??latestSettings.systemPages,record(final).systemModules.filter((m:any)=>!m.parentId).map((m:any)=>m.id)),systemTemplate:{id:template.id,version:details.version,baseline:data}})}});
      });
      return { project: updated };
    }
    const character = q.characterId
      ? await prisma.character.findFirst({
          where: { id: q.characterId, projectId: p.projectId },
        })
      : null;
    if (q.characterId && !character)
      throw Object.assign(new Error("Персонаж не найден"), { statusCode: 404 });
    const binding = record(record(character?.metadata).systemTemplate);
    const merged =
      character && binding.id === template.id
        ? inheritTemplate(characterTemplate(character), binding.baseline, data)
        : { value: data, conflicts: [] };
    if (q.preview)
      return {
        preview: {
          kind: "character",
          name: template.value,
          version: details.version,
          conflicts: merged.conflicts,
          data: merged.value,
        },
      };
    const values = characterTemplate(record(merged.value));
    values.metadata = {
      ...record(values.metadata),
      ...(character
        ? { systemEffects: record(character.metadata).systemEffects ?? [] }
        : {}),
      systemTemplate: {
        id: template.id,
        version: details.version,
        baseline: data,
      },
    };
    if(character){const changed=await prisma.character.updateMany({where:{id:character.id,updatedAt:character.updatedAt},data:values as Prisma.CharacterUpdateManyMutationInput});if(!changed.count)throw Object.assign(new Error('Персонаж изменился. Повторите просмотр изменений.'),{statusCode:409});return{character:await prisma.character.findUniqueOrThrow({where:{id:character.id}})};}
    return{character:await prisma.character.create({data:{...values,projectId:p.projectId}as Prisma.CharacterUncheckedCreateInput})};
  });
}
/** Future authoring writes retain the old sheet. Failures are reported, never disguised as a saved history. */
export function installSystemJournal(app: FastifyInstance) {
  const previousParticipants = new WeakMap<object, string[]>();
  app.addHook("preHandler", async (req) => {
    const p = record(req.params);
    if (
      req.method === "PUT" &&
      p.chapterId &&
      (req.routeOptions.url ?? "").endsWith("/ledger")
    ) {
      const projectId = await universeProjectId(p.projectId);
      const rows = await prisma.characterLedger.findMany({
        where: { projectId, chapterId: p.chapterId },
        select: { characterId: true },
        distinct: ["characterId"],
      });
      previousParticipants.set(
        req,
        rows.map((r) => r.characterId),
      );
    }
  });

  app.addHook("onSend", async (req, reply, payload) => {
    const p = record(req.params);
    if (
      reply.statusCode >= 400 ||
      !["POST", "PUT", "PATCH"].includes(req.method) ||
      !p.projectId
    )
      return payload;
    const route = req.routeOptions.url ?? "";
    const templateApply=route.endsWith('/templates/apply')&&record(req.body).preview===false;
    const pageImport=route.endsWith('/pages/import')&&record(req.body).apply===true;
    const systemCopy=route.endsWith('/copy-system')&&record(req.body).apply===true;
    if((!/(?:characters|copy-character|calculators|rpg|system-workbench\/layout|chapters.*ledger)/.test(route)&&!templateApply&&!systemCopy&&!pageImport)||route.endsWith('/history')||(route.includes('/templates')&&!templateApply))return payload;
    const recorded=await guardSystemJournal(async()=>{
      const worldId = await universeProjectId(p.projectId);
      if (route.endsWith("/system-workbench/layout"))
        await captureProjectSheets(worldId, "Изменение настроек системы");
      const response=typeof payload==='string'?record(JSON.parse(payload)):{};
      if(pageImport)await captureProjectSheets(worldId,'Импорт систем из файла');
      if(templateApply&&response.project)await captureProjectSheets(worldId,'Применение шаблона системы');
      if(systemCopy)await captureProjectSheets(record(req.body).targetProjectId,'Копирование системы');
      let ids: string[] = [];
      if (p.characterId) ids = [p.characterId];
      else if (p.chapterId)
        ids = (
          await prisma.characterLedger.findMany({
            where: { projectId: worldId, chapterId: p.chapterId },
            select: { characterId: true },
            distinct: ["characterId"],
          })
        ).map((x) => x.characterId);
      else if ((route.includes("/characters")||route.endsWith("/copy-character")||templateApply) && typeof payload === "string") {
        const id = record(JSON.parse(payload)).character?.id;
        if (id) ids = [id];
      }
      for (const id of new Set([
        ...ids,
        ...(previousParticipants.get(req) ?? []),
      ]))
        if (
          await prisma.character.findFirst({
            where: { id, projectId: worldId },
            select: { id: true },
          })
        )
          await captureSheet(
            worldId,
            id,
            route.endsWith("/ledger")
              ? "Изменение параметров"
              : route.endsWith("/effects")
                ? "Изменение эффектов"
                : route.includes("/points")
                  ? "Распределение очков"
                  : "Редактирование персонажа",
            p.chapterId ? { chapterId: p.chapterId } : undefined,
          );

    },{projectId:p.projectId,characterId:p.characterId,requestId:req.id,route},failure=>{
      app.log.error({...failure,err:failure.error},'Не сохранена история листа');
      captureError(failure.error,{code:failure.code,projectId:p.projectId,requestId:req.id});
    });
    if(!recorded)reply.header('X-System-History','failed');
    return payload;
  });
}
