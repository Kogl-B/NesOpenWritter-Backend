import { publicBookReport } from "../lib/bookReportProjection.js";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { getProjectAccess } from "../lib/access.js";
import { universeProjectId } from "../lib/universe.js";
import { obj } from "../lib/bookExtractionApply.js";
import { BOOK_EXTRACT_PURPOSE } from "../lib/ai/bookExtract.js";
import {
  mutateAiLayer,
  LayerConflict,
  LayerHttpError,
} from "../lib/bookAiLayers.js";
export const aiChangeLayerRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: { projectId: string }; Querystring: { cursor?: string } }>(
    "/api/projects/:projectId/ai-change-layers",
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await getProjectAccess(req.params.projectId, req.user!.id)))
        return reply.code(404).send({ error: "Проект не найден" });
      const q = z
          .object({ cursor: z.string().min(1).optional() })
          .parse(req.query),
        root = await universeProjectId(req.params.projectId);
      const projects = await prisma.project.findMany({
        where: { OR: [{ id: root }, { universeId: root }] },
        select: { id: true, name: true },
      });
      if (
        q.cursor &&
        !(await prisma.aiJob.findFirst({
          where: {
            id: q.cursor,
            projectId: { in: projects.map((p) => p.id) },
            status: "done",
            request: { path: ["purpose"], equals: BOOK_EXTRACT_PURPOSE },
          },
          select: { id: true },
        }))
      )
        return reply.code(404).send({ error: "Страница слоёв не найдена" });
      const pending = await prisma.aiJob.count({
        where: {
          projectId: { in: projects.map((p) => p.id) },
          status: { in: ["queued", "running"] },
          request: { path: ["purpose"], equals: BOOK_EXTRACT_PURPOSE },
        },
      });
      const jobs = await prisma.aiJob.findMany({
        where: {
          projectId: { in: projects.map((p) => p.id) },
          status: "done",
          request: { path: ["purpose"], equals: BOOK_EXTRACT_PURPOSE },
        },
        ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 51,
        select: {
          id: true,
          projectId: true,
          createdAt: true,
          request: true,
          result: true,
        },
      });
      const newest = new Map<string, string>();
      const sourceKey = (j: any) =>
        JSON.stringify([
          j.projectId,
          obj(j.request).sourceChapterId,
          obj(j.request).context,
        ]);
      for (const j of jobs)
        if (obj(j.result).qualityVersion === 4 && !newest.has(sourceKey(j)))
          newest.set(sourceKey(j), j.id);
      return {
        pending,
        layers: await Promise.all(
          jobs.slice(0, 50).map(async (j) => {
            const r = await publicBookReport(j, req.user!.id),
              input = obj(j.request),
              layer = r.aiLayer ?? {
                version: 0,
                revision: 0,
                state: r.applied ? "legacy" : "draft",
                name: "Обработка книги",
                changes: [],
                counts: r.applied ?? {},
                history: [],
              };
            return {
              id: j.id,
              projectId: j.projectId,
              bookName: projects.find((p) => p.id === j.projectId)?.name ?? "",
              chapterId: input.sourceChapterId,
              createdAt: j.createdAt,
              layer,
              extraction: r.extraction,
              qualityVersion: r.qualityVersion ?? 1,
              validationError:
                r.validationError ??
                (layer.state === "draft" &&
                newest.has(sourceKey(j)) &&
                newest.get(sourceKey(j)) !== j.id
                  ? "Есть более свежий результат этой главы. Этот старый черновик доступен для просмотра."
                  : null),
              applyError: r.applyError ?? null,
            };
          }),
        ),
        next: jobs.length > 50 ? jobs[49]!.id : null,
      };
    },
  );
  app.post<{ Params: { projectId: string; jobId: string; action: string } }>(
    "/api/projects/:projectId/ai-change-layers/:jobId/:action",
    async (req, reply) => {
      app.requireAuth(req);
      const action = z
          .enum(["apply", "revert", "discard"])
          .parse(req.params.action),
        body = z.object({ revision: z.number().int().min(0) }).parse(req.body);
      try {
        return {
          layer: await mutateAiLayer(
            req.user!.id,
            req.params.projectId,
            req.params.jobId,
            action,
            body.revision,
          ),
        };
      } catch (error) {
        if (error instanceof LayerConflict)
          return reply.code(409).send({
            code: error.code,
            error: error.message,
            details: { conflicts: error.conflicts },
          });
        if (error instanceof LayerHttpError)
          return reply
            .code(error.statusCode)
            .send({ code: error.code, error: error.message });
        throw error;
      }
    },
  );
};
