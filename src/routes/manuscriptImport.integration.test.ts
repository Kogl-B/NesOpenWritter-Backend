import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

// Opt-in local integration test. It creates and removes only its own QA user.
assert.equal(
  process.env.MANUSCRIPT_IMPORT_LOCAL_QA,
  "1",
  "Explicit local QA opt-in required",
);
const database = new URL(process.env.DATABASE_URL ?? "http://missing");
assert.ok(
  ["localhost", "127.0.0.1"].includes(database.hostname) &&
    database.port === "5434" &&
    database.pathname === "/nesopenwritter",
  "Local QA database only",
);
database.searchParams.set("connection_limit", "1");
const origin = "http://127.0.0.1:5173";
Object.assign(process.env, {
  DATABASE_URL: database.href,
  NODE_ENV: "test",
  LOG_LEVEL: "fatal",
  BETTER_AUTH_URL: origin,
  FRONTEND_URL: origin,
  CORS_ORIGIN: origin,
  SENTRY_DSN: "",
  REQUIRE_EMAIL_VERIFICATION: "false",
});
const { buildApp } = await import("../app.js");
const { prisma } = await import("../lib/prisma.js");
const { auth } = await import("../lib/auth.js");
const { storageSql } = await import("./account.js");
const { serviceAccess } = await import("../lib/serviceSubscriptions.js");
const { getTier, MB } = await import("../lib/tiers.js");

test("append and backup restore account for actual JSONB and revision storage atomically", async () => {
  const app = await buildApp();
  const id = "manuscript-import-qa-" + randomUUID();
  const email = id + "@example.invalid",
    password = randomUUID() + "!";
  try {
    await prisma.user.create({
      data: {
        id,
        email,
        name: "Manuscript import QA",
        emailVerified: true,
        settings: { author: true },
      },
    });
    await prisma.account.create({
      data: {
        userId: id,
        accountId: id,
        providerId: "credential",
        password: await (await auth.$context).password.hash(password),
      },
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { origin },
      payload: { email, password },
    });
    assert.equal(login.statusCode, 200);
    const headers = {
      origin,
      cookie: login.cookies.map((c) => c.name + "=" + c.value).join("; "),
    };
    const book = await prisma.project.create({
      data: {
        ownerId: id,
        name: "Import quota QA",
        settings: { structure: "chapters" },
      },
    });
    const content = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Б".repeat(12000) }],
        },
      ],
    };
    const chapter = await prisma.chapter.create({
      data: {
        projectId: book.id,
        title: "Chapter",
        kind: "chapter",
        content,
        wordCount: 1,
        charCount: 12000,
      },
    });
    const backup = await prisma.chapterRevision.create({
      data: {
        chapterId: chapter.id,
        authorId: id,
        label: "До импорта: QA",
        content,
        wordCount: 1,
      },
    });
    const root = "/api/projects/" + book.id + "/manuscript-import";
    const file = {
      filename: "quota.txt",
      base64: Buffer.from("x").toString("base64"),
      unitId: chapter.id,
    };
    const preview = await app.inject({
      method: "POST",
      url: root + "/preview",
      headers,
      payload: file,
    });
    assert.equal(preview.statusCode, 200, preview.body);
    const used = Number(
      (await prisma.$queryRaw<Array<{ total: bigint }>>(storageSql(id)))[0]!
        .total,
    );
    const limit = getTier(
      (await serviceAccess(prisma, id)).plan,
    ).storageLimitMb;
    assert.ok(limit != null);
    const size = limit * MB - used - 1024;
    assert.ok(size > 0);
    await prisma.storedFile.create({
      data: {
        userId: id,
        projectId: book.id,
        key: "users/" + id + "/projects/" + book.id + "/other/qa-quota-only",
        sizeBytes: size,
        kind: "other",
      },
    });
    const before = {
      jobs: await prisma.exportJob.count({ where: { projectId: book.id } }),
      revisions: await prisma.chapterRevision.count({
        where: { chapterId: chapter.id },
      }),
      files: await prisma.storedFile.count({ where: { userId: id } }),
    };
    const append = await app.inject({
      method: "POST",
      url: root + "/commit",
      headers,
      payload: {
        ...file,
        sha256: preview.json().sha256,
        requestId: randomUUID(),
        mode: "content",
        action: "append",
        version: chapter.updatedAt.toISOString(),
        title: "QA",
        split: false,
        structure: "chapters",
      },
    });
    assert.equal(append.statusCode, 403, append.body);
    const restore = await app.inject({
      method: "POST",
      url: root + "/backups/" + chapter.id + "/restore",
      headers,
      payload: {
        revisionId: backup.id,
        version: chapter.updatedAt.toISOString(),
      },
    });
    assert.equal(restore.statusCode, 403, restore.body);
    assert.deepEqual(
      (await prisma.chapter.findUniqueOrThrow({ where: { id: chapter.id } }))
        .content,
      content,
    );
    assert.deepEqual(
      {
        jobs: await prisma.exportJob.count({ where: { projectId: book.id } }),
        revisions: await prisma.chapterRevision.count({
          where: { chapterId: chapter.id },
        }),
        files: await prisma.storedFile.count({ where: { userId: id } }),
      },
      before,
    );
    assert.equal(
      await prisma.appErrorReport.count({ where: { userId: id } }),
      0,
      "Normal quota rejection must not create a critical incident",
    );
  } finally {
    await prisma.user.deleteMany({
      where: { id, email, name: "Manuscript import QA" },
    });
    await app.close();
    await prisma.$disconnect();
  }
});
