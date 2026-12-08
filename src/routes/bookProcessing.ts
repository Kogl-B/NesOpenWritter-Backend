import { publicBookReport } from "../lib/bookReportProjection.js";
import { aiChangeLayerRoutes } from "./aiChangeLayers.js";
import { mutateAiLayer } from "../lib/bookAiLayers.js";
import { ensureProvider } from "../lib/ai/meter.js";
import { bookExtractReserveCents } from "../lib/ai/completeWork.js";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { getProjectAccess } from "../lib/access.js";
import { universeProjectId } from "../lib/universe.js";
import { enqueueAiJob } from "../lib/ai/jobs.js";
import { BOOK_EXTRACT_PURPOSE } from "../lib/ai/bookExtract.js";
import { chapterText, obj } from "../lib/bookExtractionApply.js";
export const bookProcessingRoutes: FastifyPluginAsync = async (app) => {
  await app.register(aiChangeLayerRoutes);
  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/book-processing/options",
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await getProjectAccess(req.params.projectId, req.user!.id)))
        return reply.code(404).send({ error: "Проект не найден" });
      const provider = await ensureProvider(),
        user = await prisma.user.findUniqueOrThrow({
          where: { id: req.user!.id },
          select: { aiBalanceCents: true, settings: true },
        });
      return {
        enabled: provider.enabled && !!provider.keyCipher,
        reservedCents:
          obj(obj(user.settings).aiPay).useWallet === true
            ? bookExtractReserveCents(provider)
            : 0,
        availableCents: user.aiBalanceCents,
      };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/book-processing",
    async (req, reply) => {
      app.requireAuth(req);
      const id = req.params.projectId,
        role = await getProjectAccess(id, req.user!.id);
      if (!role || role === "viewer")
        return reply.code(403).send({ error: "Нет доступа к обработке книги" });
      const body = z
        .object({
          chapterIds: z.array(z.string()).min(1).max(100),
          requestId: z.string().uuid(),
        })
        .parse(req.body);
      const all = await prisma.chapter.findMany({
          where: { projectId: id },
          orderBy: { orderIndex: "asc" },
        }),
        selected = all.filter(
          (c) => body.chapterIds.includes(c.id) && c.kind === "chapter",
        );
      if (selected.length !== body.chapterIds.length)
        return reply.code(400).send({ error: "Выберите главы этой книги" });
      for (const chapter of selected) {
        const context = chapterText(chapter, all);
        if (!context.trim() || context.length > 120000)
          return reply.code(400).send({
            error: `Глава «${chapter.title}»: нужен текст до 120000 знаков`,
          });
      }
      const jobs = [],
        errors = [];
      for (const chapter of selected) {
        const context = chapterText(chapter, all);
        try {
          const previous = await prisma.aiJob.findFirst({
            where: {
              userId: req.user!.id,
              projectId: id,
              kind: "text",
              status: "done",
              AND: [
                { result: { path: ["qualityVersion"], equals: 4 } },
                {
                  request: { path: ["purpose"], equals: BOOK_EXTRACT_PURPOSE },
                },
                { request: { path: ["sourceChapterId"], equals: chapter.id } },
                { request: { path: ["context"], equals: context } },
              ],
            },
            orderBy: { createdAt: "desc" },
            select: { id: true },
          });
          if (previous) {
            jobs.push({
              id: previous.id,
              chapterId: chapter.id,
              title: chapter.title,
            });
            continue;
          }
          const requestId =
            body.requestId.slice(0, 24) +
            (await import("node:crypto"))
              .createHash("sha256")
              .update(chapter.id)
              .digest("hex")
              .slice(0, 12);
          const job = await enqueueAiJob({
            userId: req.user!.id,
            email: req.user!.email,
            kind: "text",
            projectId: id,
            request: {
              purpose: BOOK_EXTRACT_PURPOSE,
              projectId: id,
              sourceChapterId: chapter.id,
              context,
              requestId,
            },
          });
          void job.done.catch(() => {});
          jobs.push({
            id: job.id,
            chapterId: chapter.id,
            title: chapter.title,
          });
        } catch (error) {
          errors.push({
            chapterId: chapter.id,
            title: chapter.title,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return reply.code(jobs.length ? 202 : 400).send({
        jobs,
        errors,
        ...(!jobs.length ? { error: "Не удалось запустить главы" } : {}),
      });
    },
  );
  app.post<{ Params: { projectId: string; jobId: string } }>(
    "/api/projects/:projectId/book-processing/:jobId/apply",
    async (req, reply) => {
      app.requireAuth(req);
      const role = await getProjectAccess(req.params.projectId, req.user!.id);
      if (!role || role === "viewer")
        return reply.code(403).send({ error: "Нет доступа" });
      const job = await prisma.aiJob.findFirst({
        where: {
          id: req.params.jobId,
          projectId: req.params.projectId,
          userId: req.user!.id,
        },
      });
      if (!job) return reply.code(404).send({ error: "Отчёт не найден" });
      try {
        const revision =
          z
            .object({ revision: z.number().int().min(0).optional() })
            .parse(req.body ?? {}).revision ??
          Number(obj(obj(job.result).aiLayer).revision ?? 0);
        const layer = await mutateAiLayer(
          req.user!.id,
          job.projectId,
          job.id,
          "apply",
          revision,
        );
        return { applied: layer.counts, layer };
      } catch (e) {
        return reply.code(409).send({
          error:
            e instanceof Error ? e.message : "Не удалось применить извлечённое",
        });
      }
    },
  );
  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/reports",
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await getProjectAccess(req.params.projectId, req.user!.id)))
        return reply.code(404).send({ error: "Проект не найден" });
      const root = await universeProjectId(req.params.projectId),
        projects = await prisma.project.findMany({
          where: { OR: [{ id: root }, { universeId: root }] },
          select: { id: true },
        }),
        allowed = projects.map((p) => p.id);
      const jobs = await prisma.aiJob.findMany({
        where: {
          projectId: { in: allowed },
          kind: { in: ["text", "timeline"] },
        },
        orderBy: { createdAt: "desc" },
        take: 100,
        select: {
          id: true,
          projectId: true,
          status: true,
          createdAt: true,
          finishedAt: true,
          request: true,
          result: true,
          error: true,
        },
      });
      return {
        reports: await Promise.all(
          jobs.map(async (j) => ({
            ...j,
            result: await publicBookReport(j, req.user!.id),
            request: {
              purpose: obj(j.request).purpose,
              sourceChapterId: obj(j.request).sourceChapterId,
            },
          })),
        ),
      };
    },
  );
};
