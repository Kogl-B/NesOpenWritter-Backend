import { prisma } from "./prisma.js";
import { captureError } from "./sentry.js";
export const CLIENT_INVARIANT_CODES = new Set([
  "SYSTEM_LAYOUT_SAVE_FAILED",
  "CHAPTER_PARAMETERS_MISMATCH",
  "WORLD_DOCUMENT_IDENTITY_INVALID",
  "REPORT_SEARCH_INDEX_INCOMPLETE",
  "BLACKLIST_QUERY_INVALID",
  "AI_LAYER_LIST_INVALID",
]);
export async function alertInvariantOperators(
  code: string,
  sourceId: string,
  db: Pick<typeof prisma, "user" | "notification"> = prisma,
) {
  const operators = await db.user.findMany({
    where: { accountStatus: "admin" },
    select: { id: true },
  });
  if (operators.length)
    await db.notification.createMany({
      data: operators.map((p) => ({
        userId: p.id,
        kind: "publish_error",
        title: "Ошибка проверки данных",
        body: code + " · " + sourceId,
        href: "/admin1?section=errors",
        eventKey: "invariant:" + code + ":" + sourceId,
      })),
      skipDuplicates: true,
    });
}
export async function reportInvariantFailure(
  userId: string,
  code: string,
  sourceId: string,
  error: unknown,
  db: Pick<typeof prisma, "appErrorReport" | "user" | "notification"> = prisma,
) {
  const message = JSON.stringify({
    severity: "critical",
    taskId: "tm-zz7u2",
    code,
    sourceId,
    error: error instanceof Error ? error.message : String(error),
  });
  console.error(message);
  captureError(error, { code, sourceId, severity: "critical" });
  await db.appErrorReport.create({
    data: { userId, page: "/account", message },
  });
  await alertInvariantOperators(code, sourceId, db);
}
