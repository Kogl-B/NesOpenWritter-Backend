import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { logger } from "../lib/logger.js";
import { captureError } from "../lib/sentry.js";
import { wikiLayoutBroken } from "../lib/wikiLayoutPolicy.js";
import { prisma } from "../lib/prisma.js";
import { loadWiki, wikiContext, wikiRevision } from "../lib/automaticWiki.js";
import { searchWiki, summarizeWiki } from "../lib/automaticWikiModel.js";

const query = z.object({
  q: z.string().trim().max(200).default(""),
  category: z.string().max(300).default(""),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  revision: z.string().max(40).optional(),
});
export const automaticWikiRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("onRequest", async (req, reply) => {
    app.requireAuth(req);
    reply.header("Cache-Control", "private, no-store");
  });
  const base = "/api/projects/:projectId/wiki/encyclopedia";
  const reported = new Map<string, number>();
  app.post<{ Params: { projectId: string } }>(
    base + "/diagnostics",
    async (req, reply) => {
      const data = z
        .object({
          width: z.number().min(0).max(20000),
          display: z.string().max(30),
          columns: z.string().max(200),
        })
        .parse(req.body);
      if (!(await wikiContext(req.params.projectId, req.user!.id)))
        return reply.status(404).send({ error: "Вики недоступна." });
      const key = req.user!.id + ":" + req.params.projectId;
      if (
        wikiLayoutBroken(data.width, data.display, data.columns) &&
        Date.now() - (reported.get(key) ?? 0) > 600000
      ) {
        if (reported.size > 500) reported.clear();
        reported.set(key, Date.now());
        const code = "WIKI_LAYOUT_INVARIANT";
        logger.fatal(
          {
            code,
            projectId: req.params.projectId,
            userId: req.user!.id,
            ...data,
          },
          "Нарушена компоновка автовики",
        );
        captureError(new Error(code), {
          projectId: req.params.projectId,
          ...data,
        });
      }
      return reply.status(204).send();
    },
  );
  app.get<{ Params: { projectId: string } }>(base, async (req, reply) =>
    prisma.$transaction(async (tx) => {
      const context = await wikiContext(req.params.projectId, req.user!.id, tx);
      if (!context)
        return reply.status(404).send({ error: "Вики недоступна." });
      const { q, category, page, revision } = query.parse(req.query),
        data = await loadWiki(
          context.scopeId,
          context.sources,
          tx,
          context.scopeIds,
        );
      if (revision === data.revision) return { unchanged: true, revision };
      const found = searchWiki(data.articles, q, category),
        size = 48;
      const categories = [...new Set(data.articles.map((a) => a.category))].map(
        (name) => ({
          name,
          count: data.articles.filter((a) => a.category === name).length,
        }),
      );
      return {
        project: {
          id: context.projectId,
          name: context.name,
          shared: context.shared,
          scopeId: context.scopeId,
          scopeName: data.project.name,
        },
        revision: data.revision,
        total: data.articles.length,
        matched: found.length,
        page,
        pages: Math.max(1, Math.ceil(found.length / size)),
        categories,
        items: found.slice((page - 1) * size, page * size).map(summarizeWiki),
        navigation: data.articles.map((a) => ({
          key: a.key,
          title: a.title,
          category: a.category,
        })),
        recent: [...data.articles]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 5)
          .map(summarizeWiki),
      };
    }),
  );
  app.get<{ Params: { projectId: string; key: string } }>(
    base + "/article/:key",
    async (req, reply) =>
      prisma.$transaction(async (tx) => {
        const context = await wikiContext(
          req.params.projectId,
          req.user!.id,
          tx,
        );
        if (!context)
          return reply.status(404).send({ error: "Вики недоступна." });
        const data = await loadWiki(
          context.scopeId,
          context.sources,
          tx,
          context.scopeIds,
        );
        const article = data.articles.find((a) => a.key === req.params.key);
        if (!article)
          return reply.status(404).send({
            error: "Статья не найдена. Возможно, исходный материал удалён.",
          });
        return {
          article,
          revision: data.revision,
          backlinks: data.articles
            .filter(
              (a) =>
                a.key !== article.key &&
                a.related.some((r) => r.key === article.key),
            )
            .map((a) => ({ key: a.key, title: a.title, category: a.category })),
        };
      }),
  );
  // Lightweight change observation. No pictures or article bodies are transferred here.
  app.get<{ Params: { projectId: string } }>(
    base + "/revision",
    async (req, reply) =>
      prisma.$transaction(async (tx) => {
        const context = await wikiContext(
          req.params.projectId,
          req.user!.id,
          tx,
        );
        if (!context)
          return reply.status(404).send({ error: "Вики недоступна." });
        return {
          revision: await wikiRevision(context.scopeIds, context.sources, tx),
        };
      }),
  );
};
