import { Prisma } from "@prisma/client";
import * as Sentry from "@sentry/node";
import { prisma } from "./prisma.js";
import { getProjectAccess } from "./access.js";
import { logger } from "./logger.js";
import {
  buildWiki,
  record,
  text,
  type WikiInput,
  type WikiSource,
} from "./automaticWikiModel.js";

type Db = Pick<
  typeof prisma,
  | "$queryRaw"
  | "project"
  | "character"
  | "location"
  | "mapElement"
  | "mapDrawing"
  | "wikiPage"
  | "characterRelation"
  | "item"
>;
const allSources: WikiSource[] = [
  "world",
  "characters",
  "cartographer",
  "wiki",
  "items",
];
export async function wikiContext(
  projectId: string,
  userId: string,
  db: Db = prisma,
) {
  const [target] = await db.$queryRaw<
    Array<{ id: string; name: string; ownerId: string; rootId: string | null }>
  >`SELECT id,name,"ownerId",to_jsonb(p)->>'universeId' AS "rootId" FROM projects p WHERE id=${projectId}`;
  if (!target) return null;
  const role = await getProjectAccess(projectId, userId);
  let sources = new Set(allSources);
  if (!role) {
    const links = await db.$queryRaw<
      { permissions: unknown }[]
    >`SELECT l.permissions FROM project_invitation_links l JOIN project_invitation_members m ON m."linkId"=l.id WHERE l."projectId"=${projectId} AND m."userId"=${userId} AND l."revokedAt" IS NULL FOR SHARE OF l`;
    sources = allowedSharedWiki(links.map((l) => l.permissions));
    if (!sources.size) return null;
  }
  let scopeId = target.id;
  if (target.rootId) {
    const root = await db.project.findFirst({
      where: { id: target.rootId, ownerId: target.ownerId },
      select: { id: true },
    });
    if (root && (role === "owner" || (await getProjectAccess(root.id, userId))))
      scopeId = root.id;
  }
  return {
    projectId,
    shared: !role,
    scopeId,
    scopeIds: [...new Set([scopeId, target.id])],
    name: target.name,
    sources,
  };
}
export async function wikiRevision(
  scopeIds: string[],
  allowed: ReadonlySet<WikiSource>,
  db: Pick<Db, "$queryRaw"> = prisma,
) {
  const rows = [
    Prisma.sql`SELECT 'project:'||id||':'||"updatedAt"::text||':'||md5(settings::text) AS value FROM projects WHERE id IN (${Prisma.join(scopeIds)})`,
  ];
  const tables: Partial<Record<WikiSource, string[]>> = {
    characters: ["characters", "character_relations"],
    cartographer: ["locations", "map_elements", "map_drawings"],
    wiki: ["wiki_pages"],
    items: ["items"],
  };
  for (const source of allowed)
    for (const table of tables[source] ?? [])
      rows.push(
        Prisma.sql`SELECT ${table}||':'||id||':'||COALESCE(to_jsonb(t)->>'updatedAt',md5(to_jsonb(t)::text)) AS value FROM ${Prisma.raw('"' + table + '"')} t WHERE "projectId" IN (${Prisma.join(scopeIds)})`,
      );
  const [row] = await db.$queryRaw<
    { revision: string }[]
  >`SELECT md5(COALESCE(string_agg(value,'|' ORDER BY value),'')) AS revision FROM (${Prisma.join(rows, " UNION ALL ")}) versions`;
  return row!.revision;
}
export async function loadWiki(
  scopeId: string,
  allowed: ReadonlySet<WikiSource>,
  db: Db = prisma,
  scopeIds: string[] = [scopeId],
) {
  const project = await db.project.findUniqueOrThrow({
    where: { id: scopeId },
    select: { id: true, name: true, settings: true, updatedAt: true },
  });
  const [characters, locations, maps, drawings, pages, relations, items] =
    await Promise.all([
      allowed.has("characters")
        ? db.character.findMany({ where: { projectId: { in: scopeIds } } })
        : [],
      allowed.has("cartographer")
        ? db.location.findMany({ where: { projectId: { in: scopeIds } } })
        : [],
      allowed.has("cartographer")
        ? db.mapElement.findMany({ where: { projectId: { in: scopeIds } } })
        : [],
      allowed.has("cartographer")
        ? db.mapDrawing.findMany({ where: { projectId: { in: scopeIds } } })
        : [],
      allowed.has("wiki")
        ? db.wikiPage.findMany({ where: { projectId: { in: scopeIds } } })
        : [],
      allowed.has("characters")
        ? db.characterRelation.findMany({
            where: { projectId: { in: scopeIds } },
          })
        : [],
      allowed.has("items")
        ? db.item.findMany({ where: { projectId: { in: scopeIds } } })
        : [],
    ]);
  if (scopeIds.length > 1) {
    const local = await db.project.findUniqueOrThrow({
      where: { id: scopeIds.at(-1)! },
      select: { settings: true, updatedAt: true },
    });
    const rootSettings = record(project.settings),
      localSettings = record(local.settings);
    const tables = new Map(
      [
        ...(Array.isArray(rootSettings.worldTables)
          ? rootSettings.worldTables
          : []),
        ...(Array.isArray(localSettings.worldTables)
          ? localSettings.worldTables
          : []),
      ].map((t) => [text(record(t).id), t]),
    );
    project.settings = {
      ...rootSettings,
      ...localSettings,
      worldNotes: [
        text(rootSettings.worldNotes),
        text(localSettings.worldNotes),
      ]
        .filter(Boolean)
        .join("\n\n"),
      worldTables: [...tables.values()],
    } as typeof project.settings;
    if (+local.updatedAt > +project.updatedAt)
      project.updatedAt = local.updatedAt;
  }
  const input: WikiInput = {
    project,
    items: items as unknown as Record<string, unknown>[],
    characters: characters as unknown as Record<string, unknown>[],
    locations: locations as unknown as Record<string, unknown>[],
    maps: maps as unknown as Record<string, unknown>[],
    drawings: drawings as unknown as Record<string, unknown>[],
    pages: pages as unknown as Record<string, unknown>[],
    relations: relations as unknown as Record<string, unknown>[],
  };
  const articles = buildWiki(input, allowed, (code) => {
    const error = new Error(code);
    logger.fatal(
      { code, scopeId, source: "automaticWiki", task: "tm-100w" },
      "Нарушена полнота автовики",
    );
    Sentry.captureException(error, { tags: { code, scopeId } });
  });
  const revision = await wikiRevision(scopeIds, allowed, db);
  return { project, articles, revision };
}
export function allowedSharedWiki(permissions: unknown) {
  const links = (Array.isArray(permissions) ? permissions : [permissions]).map(
    record,
  );
  const readable = (v: unknown) => v === "read" || v === "edit";
  return !links.some((p) => readable(p.wiki))
    ? new Set<WikiSource>()
    : new Set<WikiSource>(
        allSources.filter(
          (s) => s === "wiki" || links.some((p) => readable(p[s])),
        ),
      );
}
export { record, text };
