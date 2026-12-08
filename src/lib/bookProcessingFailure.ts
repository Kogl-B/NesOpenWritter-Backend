import { prisma } from "./prisma.js";
import { captureError } from "./sentry.js";
export async function reportBookProcessingFailure(
  userId: string,
  projectId: string,
  jobId: string,
  code: string,
  error: unknown,
  db: Pick<typeof prisma, "appErrorReport" | "user" | "notification"> = prisma,
) {
  const message = JSON.stringify({
    severity: "critical",
    taskId: code.startsWith("SPELLING_")
      ? "tm-bb6sl"
      : code.startsWith("BOOK_IDENTITY_")
        ? "tm-exjxl"
        : code.startsWith("BOOK_STATE_")
          ? "tm-9cjs5"
          : "tm-jvxgd",
    code,
    jobId,
    projectId,
    error: error instanceof Error ? error.message : String(error),
  });
  console.error(message);
  captureError(error, { code, jobId, projectId, severity: "critical" });
  const report = await db.appErrorReport.create({
    data: { userId, page: `/projects/${projectId}/reports`, message },
  });
  const operators = await db.user.findMany({
    where: { accountStatus: "admin" },
    select: { id: true },
  });
  if (operators.length)
    await db.notification.createMany({
      data: operators.map((p) => ({
        userId: p.id,
        kind: "publish_error",
        title: "Ошибка обработки книги",
        body: `${code} · задача ${jobId}. Подробности в журнале ошибок.`,
        href: "/admin1?section=errors",
        eventKey: `book-processing-error:${jobId}:${code}`,
      })),
      skipDuplicates: true,
    });
  return report.id;
}
