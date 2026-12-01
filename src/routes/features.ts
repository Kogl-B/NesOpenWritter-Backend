import { exportDirectoryChapters } from "../lib/exportDirectory.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { assertProjectOwnership, getProjectAccess } from "../lib/access.js";
import {
  generateEpub,
  generateDocx,
  generatePdf,
  generateFb2,
  manuscriptChapters,
  exportPlainText,
  exportPortableMarkdown,
  portableExportChapters,
  assertExportArchive,
  type ExportData,
} from "../lib/bookExport.js";

/**
 * v1.4-v3.0 — Дополнительные модули: знания, календарь, симулятор черт,
 * доска расследований, экспорт, совместная работа.
 */
export async function featureRoutes(app: FastifyInstance) {
  const checkProject = async (
    req: FastifyRequest<{ Params: { projectId: string } }>,
    reply: FastifyReply,
  ) => {
    app.requireAuth(req);
    if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
      reply.status(404).send({ error: "Project not found" });
      return false;
    }
    return true;
  };

  // === v1.4: Туман войны ===
  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/knowledge",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const entries = await prisma.knowledgeEntry.findMany({
        where: {
          projectId: req.params.projectId,
          character: { projectId: req.params.projectId },
          OR: [
            { eventId: null },
            { event: { projectId: req.params.projectId } },
          ],
        },
        include: { character: { select: { name: true } } },
      });
      return { entries };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/knowledge",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const input = z
        .object({
          characterId: z.string(),
          topic: z.string().min(1).max(200),
          known: z.boolean().default(true),
          detail: z.string().max(1000).optional().nullable(),
          eventId: z.string().optional().nullable(),
        })
        .parse(req.body);
      const { projectId } = req.params;
      const [character, event, existing] = await Promise.all([
        prisma.character.findFirst({
          where: { id: input.characterId, projectId },
          select: { id: true },
        }),
        input.eventId == null
          ? true
          : prisma.timelineEvent.findFirst({
              where: { id: input.eventId, projectId },
              select: { id: true },
            }),
        prisma.knowledgeEntry.findUnique({
          where: {
            characterId_topic: {
              characterId: input.characterId,
              topic: input.topic,
            },
          },
          select: { projectId: true },
        }),
      ]);
      if (!character || !event) {
        return reply
          .status(404)
          .send({ error: "Персонаж или событие не найдены в проекте" });
      }
      if (existing && existing.projectId !== projectId) {
        req.log.error(
          { code: "PROJECT_RELATION_MISMATCH", projectId },
          "Несогласованная запись знаний",
        );
        return reply
          .status(409)
          .send({ error: "Связь записи с проектом повреждена" });
      }
      const entry = await prisma.knowledgeEntry.upsert({
        where: {
          projectId,
          characterId_topic: {
            characterId: input.characterId,
            topic: input.topic,
          },
        },
        update: { known: input.known, detail: input.detail },
        create: { ...input, projectId: req.params.projectId },
      });
      return reply.status(201).send({ entry });
    },
  );

  // === v1.5: Календарь ===
  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/calendars",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const calendars = await prisma.calendar.findMany({
        where: { projectId: req.params.projectId },
      });
      return { calendars };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/calendars",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const input = z
        .object({
          name: z.string().trim().min(1).max(100),
          monthsPerYear: z.number().int().min(1).max(24).default(12),
          daysPerMonth: z.number().int().min(1).max(60).default(30),
          moonCount: z.number().int().min(0).max(5).default(1),
          epochName: z.string().trim().max(50).default("Новая эра"),
          currentYear: z.number().int().default(1),
          epochFrom: z.number().int().optional(),
          epochTo: z.number().int().optional(),
        })
        .parse(req.body);
      const { epochFrom, epochTo, ...rest } = input;
      const calendar = await prisma.calendar.create({
        data: {
          ...rest,
          ...(epochFrom !== undefined && { currentYear: epochFrom }),
          projectId: req.params.projectId,
          settings: {
            ...(epochFrom !== undefined && { epochFrom }),
            ...(epochTo !== undefined && { epochTo }),
          },
        },
      });
      return reply.status(201).send({ calendar });
    },
  );

  app.patch<{ Params: { projectId: string; calendarId: string } }>(
    "/api/projects/:projectId/calendars/:calendarId",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const input = z
        .object({
          name: z.string().trim().min(1).max(100).optional(),
          monthsPerYear: z.number().int().min(1).max(24).optional(),
          daysPerMonth: z.number().int().min(1).max(60).optional(),
          moonCount: z.number().int().min(0).max(5).optional(),
          epochName: z.string().trim().max(50).optional(),
          currentYear: z.number().int().optional(),
          epochFrom: z.number().int().optional(),
          epochTo: z.number().int().optional(),
          isDefault: z.boolean().optional(),
          settings: z.record(z.string(), z.unknown()).optional(),
        })
        .parse(req.body);
      const { projectId, calendarId } = req.params;
      try {
        const { settings, epochFrom, epochTo, ...rest } = input;
        const calendar = await prisma.$transaction(async (tx) => {
          let nextSettings = settings;
          if (epochFrom !== undefined || epochTo !== undefined) {
            const previous = await tx.calendar.findFirst({
              where: { id: calendarId, projectId },
              select: { settings: true },
            });
            const priorSettings =
              previous?.settings &&
              typeof previous.settings === "object" &&
              !Array.isArray(previous.settings)
                ? previous.settings
                : {};
            nextSettings = {
              ...priorSettings,
              ...settings,
              ...(epochFrom !== undefined && { epochFrom }),
              ...(epochTo !== undefined && { epochTo }),
            };
          }
          const updated = await tx.calendar.update({
            where: { id: calendarId, projectId },
            data: {
              ...rest,
              ...(epochFrom !== undefined && { currentYear: epochFrom }),
              ...(nextSettings !== undefined && {
                settings:
                  nextSettings as import("@prisma/client").Prisma.InputJsonValue,
              }),
            },
          });
          if (input.isDefault) {
            await tx.calendar.updateMany({
              where: { projectId, id: { not: calendarId }, isDefault: true },
              data: { isDefault: false },
            });
          }
          return updated;
        });
        return { calendar };
      } catch (error) {
        if ((error as { code?: string }).code !== "P2025") throw error;
        return reply.status(404).send({ error: "Календарь не найден" });
      }
    },
  );

  app.delete<{ Params: { projectId: string; calendarId: string } }>(
    "/api/projects/:projectId/calendars/:calendarId",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const result = await prisma.calendar.deleteMany({
        where: { id: req.params.calendarId, projectId: req.params.projectId },
      });
      if (result.count === 0)
        return reply.status(404).send({ error: "Календарь не найден" });
      return reply.status(204).send();
    },
  );

  // === v1.6: Симулятор черт ===
  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/traits",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const traits = await prisma.traitInheritance.findMany({
        where: { projectId: req.params.projectId },
      });
      return { traits };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/traits",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const input = z
        .object({
          name: z.string().trim().min(1).max(100),
          type: z
            .enum(["physical", "mental", "magical", "skill"])
            .default("physical"),
          dominant: z.boolean().default(true),
          probability: z.number().min(0).max(1).default(0.5),
        })
        .parse(req.body);
      let trait;
      try {
        trait = await prisma.traitInheritance.create({
          data: { ...input, projectId: req.params.projectId },
        });
      } catch (err) {
        if ((err as { code?: string }).code === "P2002") {
          return reply
            .status(409)
            .send({ error: "Черта с таким названием уже существует" });
        }
        throw err;
      }
      return reply.status(201).send({ trait });
    },
  );

  // === v1.7: Доска расследований ===
  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/investigation",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const [pins, threads] = await Promise.all([
        prisma.investigationPin.findMany({
          where: { projectId: req.params.projectId },
        }),
        prisma.investigationThread.findMany({
          where: {
            projectId: req.params.projectId,
            fromPin: { projectId: req.params.projectId },
            toPin: { projectId: req.params.projectId },
          },
          include: {
            fromPin: { select: { id: true, label: true, x: true, y: true } },
            toPin: { select: { id: true, label: true, x: true, y: true } },
          },
        }),
      ]);
      return { pins, threads };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/investigation/pins",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const input = z
        .object({
          x: z.number(),
          y: z.number(),
          label: z.string().trim().min(1).max(200),
          note: z.string().max(8000).optional().nullable(),
          color: z.string().max(20).default("#f7bd48"),
          entityType: z.string().optional().nullable(),
          entityId: z.string().optional().nullable(),
        })
        .parse(req.body);
      const pin = await prisma.investigationPin.create({
        data: { ...input, projectId: req.params.projectId },
      });
      return reply.status(201).send({ pin });
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/investigation/threads",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const input = z
        .object({
          fromPinId: z.string(),
          toPinId: z.string(),
          label: z.string().max(100).optional().nullable(),
        })
        .parse(req.body);
      const pinIds = [...new Set([input.fromPinId, input.toPinId])];
      const count = await prisma.investigationPin.count({
        where: { id: { in: pinIds }, projectId: req.params.projectId },
      });
      if (count !== pinIds.length)
        return reply.status(404).send({ error: "Пин не найден" });
      const thread = await prisma.investigationThread.create({
        data: { ...input, projectId: req.params.projectId },
        include: {
          fromPin: { select: { id: true, label: true, x: true, y: true } },
          toPin: { select: { id: true, label: true, x: true, y: true } },
        },
      });
      return reply.status(201).send({ thread });
    },
  );

  app.patch<{ Params: { projectId: string; pinId: string } }>(
    "/api/projects/:projectId/investigation/pins/:pinId",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const input = z
        .object({
          x: z.number().optional(),
          y: z.number().optional(),
          label: z.string().trim().min(1).max(200).optional(),
          note: z.string().max(8000).nullable().optional(),
          color: z.string().max(20).optional(),
          entityType: z.string().max(40).nullable().optional(),
          entityId: z.string().nullable().optional(),
        })
        .parse(req.body);
      const existing = await prisma.investigationPin.findFirst({
        where: { id: req.params.pinId, projectId: req.params.projectId },
        select: { id: true },
      });
      if (!existing) return reply.status(404).send({ error: "Пин не найден" });
      const pin = await prisma.investigationPin.update({
        where: { id: existing.id },
        data: input,
      });
      return { pin };
    },
  );

  app.delete<{ Params: { projectId: string; threadId: string } }>(
    "/api/projects/:projectId/investigation/threads/:threadId",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const result = await prisma.investigationThread.deleteMany({
        where: { id: req.params.threadId, projectId: req.params.projectId },
      });
      if (result.count === 0)
        return reply.status(404).send({ error: "Нить не найдена" });
      return reply.status(204).send();
    },
  );

  app.delete<{ Params: { projectId: string; pinId: string } }>(
    "/api/projects/:projectId/investigation/pins/:pinId",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const result = await prisma.investigationPin.deleteMany({
        where: { id: req.params.pinId, projectId: req.params.projectId },
      });
      if (!result.count)
        return reply.status(404).send({ error: "Пин не найден" });
      return reply.status(204).send();
    },
  );

  // === v2.0: Экспорт ===
  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/export",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const input = z
        .object({
          format: z.enum([
            "json",
            "markdown",
            "txt",
            "epub",
            "docx",
            "pdf",
            "fb2",
          ]),
          scope: z
            .enum(["book", "chapter", "scene", "selection"])
            .default("book"),
          chapterId: z.string().min(1).optional(),
          chapterIds: z.array(z.string().min(1)).max(5000).optional(),
        })
        .parse(req.body);
      const projectId = req.params.projectId;
      const project = await prisma.project.findUniqueOrThrow({
        where: { id: projectId },
        select: {
          name: true,
          description: true,
          settings: true,
          owner: { select: { name: true } },
        },
      });
      const rows = await prisma.chapter.findMany({
        where: { projectId },
        orderBy: [{ orderIndex: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      });
      const chapters = await exportDirectoryChapters(projectId, manuscriptChapters(rows, input));
      if (!chapters.length)
        return reply
          .code(422)
          .send({ error: "В книге пока нет глав для экспорта." });
      const settings = project.settings as Record<string, unknown> | null;
      const data: ExportData = {
        projectName:
          input.scope === "book" || input.scope === "selection"
            ? project.name
            : (chapters[0]?.title ?? project.name),
        author: project.owner.name ?? "Автор",
        cover:
          input.scope === "book" && typeof settings?.cover === "string"
            ? settings.cover
            : undefined,
        chapters,
      };
      const ext = input.format === "markdown" ? "md" : input.format;
      const filename = encodeURIComponent(
        data.projectName.replace(/[\\/:*?"<>|]+/g, " ").trim() + "." + ext,
      ).replace(
        /[!'()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
      );
      reply
        .header(
          "Content-Disposition",
          `attachment; filename="manuscript.${ext}"; filename*=UTF-8''${filename}`,
        )
        .header("Cache-Control", "private, no-store");
      if (input.format === "json") {
        const [characters, items, locations, events, tags, mapElements] =
          await Promise.all([
            prisma.character.findMany({ where: { projectId } }),
            prisma.item.findMany({ where: { projectId } }),
            prisma.location.findMany({ where: { projectId } }),
            prisma.timelineEvent.findMany({ where: { projectId } }),
            prisma.tag.findMany({ where: { projectId } }),
            prisma.mapElement.findMany({ where: { projectId } }),
          ]);
        return {
          project: { name: project.name, description: project.description },
          characters,
          items,
          locations,
          events,
          tags,
          mapElements,
          chapters: await portableExportChapters(data),
          exportedAt: new Date().toISOString(),
        };
      }
      if (input.format === "txt" || input.format === "markdown")
        return reply
          .type(
            input.format === "txt"
              ? "text/plain; charset=utf-8"
              : "text/markdown; charset=utf-8",
          )
          .send(
            input.format === "markdown"
              ? await exportPortableMarkdown(data)
              : exportPlainText(data),
          );
      try {
        const generators = {
          docx: generateDocx,
          pdf: generatePdf,
          epub: generateEpub,
          fb2: generateFb2,
        };
        const buf = await generators[input.format](data);
        await assertExportArchive(buf, input.format);
        const types = {
          docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          pdf: "application/pdf",
          epub: "application/epub+zip",
          fb2: "application/xml; charset=utf-8",
        };
        return reply.type(types[input.format]).send(buf);
      } catch (error) {
        const e = error as Error & {
          statusCode?: number;
          incidentCode?: string;
        };
        if (e.statusCode && e.statusCode < 500) throw e;
        const context = {
          code: "MANUSCRIPT_EXPORT_FAILED",
          severity: "critical",
          projectId,
          format: input.format,
          scope: input.scope,
          chapterId: input.chapterId,
          requestId: req.id,
        };
        req.log.fatal(
          { ...context, err: e },
          "Не удалось сформировать корректный файл рукописи",
        );
        await prisma.appErrorReport
          .create({
            data: {
              userId: req.user!.id,
              page: `/projects/${projectId}/manuscript`,
              message: JSON.stringify(context),
            },
          })
          .catch((err) =>
            req.log.error(
              { err, ...context },
              "Не удалось записать уведомление об экспорте",
            ),
          );
        e.incidentCode = context.code;
        throw e;
      }
    },
  );

  // === v3.0: Совместная работа ===
  app.get<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/collaborators",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const collaborators = await prisma.projectCollaborator.findMany({
        where: { projectId: req.params.projectId },
        include: { user: { select: { id: true, name: true, email: true } } },
      });
      return { collaborators };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/api/projects/:projectId/collaborators",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const access = await getProjectAccess(req.params.projectId, req.user!.id);
      if (access !== "owner" && access !== "admin") {
        return reply.status(403).send({
          error: "Приглашать может владелец или администратор проекта",
        });
      }
      const input = z
        .object({
          account: z.string().trim().min(1).max(200).optional(),
          email: z.string().email().optional(),
          role: z.enum(["viewer", "editor", "admin"]).default("editor"),
        })
        .parse(req.body);
      const raw = (input.account ?? input.email ?? "").trim();
      if (!raw)
        return reply
          .status(400)
          .send({ error: "Укажите почту или код аккаунта" });
      // Почта в базе в нижнем регистре. Без @ значение — код аккаунта (User.id).
      const targetUser = raw.includes("@")
        ? await prisma.user.findUnique({ where: { email: raw.toLowerCase() } })
        : await prisma.user.findUnique({ where: { id: raw } });
      if (!targetUser) {
        return reply
          .status(404)
          .send({ error: "Аккаунт с такой почтой или кодом не найден" });
      }
      if (targetUser.id === req.user!.id) {
        return reply
          .status(400)
          .send({ error: "Нельзя пригласить самого себя" });
      }
      const collab = await prisma.projectCollaborator.upsert({
        where: {
          projectId_userId: {
            projectId: req.params.projectId,
            userId: targetUser.id,
          },
        },
        update: { role: input.role, status: "active" },
        create: {
          projectId: req.params.projectId,
          userId: targetUser.id,
          role: input.role,
          invitedById: req.user!.id,
        },
        include: { user: { select: { id: true, name: true, email: true } } },
      });
      return reply.status(201).send({ collaborator: collab });
    },
  );

  app.delete<{ Params: { projectId: string; collaboratorId: string } }>(
    "/api/projects/:projectId/collaborators/:collaboratorId",
    async (req, reply) => {
      if (!(await checkProject(req, reply))) return;
      const access = await getProjectAccess(req.params.projectId, req.user!.id);
      if (access !== "owner" && access !== "admin") {
        return reply.status(403).send({
          error: "Закрыть доступ может владелец или администратор проекта",
        });
      }
      const removed = await prisma.projectCollaborator.deleteMany({
        where: {
          id: req.params.collaboratorId,
          projectId: req.params.projectId,
        },
      });
      if (removed.count === 0)
        return reply.status(404).send({ error: "Collaborator not found" });
      return reply.status(204).send();
    },
  );

  // === Публичная ссылка (read-only) ===
  app.get<{ Params: { projectId: string } }>(
    "/api/public/:projectId/overview",
    async (req, reply) => {
      const project = await prisma.project.findUnique({
        where: { id: req.params.projectId },
        select: { name: true, description: true },
      });
      if (!project) return reply.status(404).send({ error: "Not found" });
      const [chars, locs] = await Promise.all([
        prisma.character.findMany({
          where: { projectId: req.params.projectId },
          select: { name: true, faction: true, status: true },
        }),
        prisma.location.findMany({
          where: { projectId: req.params.projectId },
          select: { name: true, kind: true },
        }),
      ]);
      return { project, characters: chars, locations: locs };
    },
  );
}
