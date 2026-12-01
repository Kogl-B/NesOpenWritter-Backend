import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import JSZip from "jszip";
assert.equal(process.env.MANUSCRIPT_IMPORT_LOCAL_QA, "1");
const db = new URL(process.env.DATABASE_URL ?? "http://missing");
assert.ok(
  ["localhost", "127.0.0.1"].includes(db.hostname) &&
    db.port === "5434" &&
    db.pathname === "/nesopenwritter",
);
db.searchParams.set("connection_limit", "1");
const origin = "http://127.0.0.1:5173";
Object.assign(process.env, {
  DATABASE_URL: db.href,
  NODE_ENV: "test",
  LOG_LEVEL: "fatal",
  BETTER_AUTH_URL: origin,
  FRONTEND_URL: origin,
  CORS_ORIGIN: origin,
  SENTRY_DSN: "",
});
const { prisma } = await import("./prisma.js");
const { buildApp } = await import("../app.js");
const { auth } = await import("./auth.js");
test("world references resolve across book/universe while public downloads keep private and future fields hidden", async () => {
  const app = await buildApp(),
    id = "qa-export-directory-" + randomUUID(),
    email = id + "@example.invalid",
    password = randomUUID() + "!";
  try {
    await prisma.user.create({
      data: {
        id,
        email,
        name: "Directory export QA",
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
    const world = await prisma.project.create({
        data: { ownerId: id, name: "World" },
      }),
      book = await prisma.project.create({
        data: {
          ownerId: id,
          universeId: world.id,
          name: "Book",
          settings: {
            readerAccess: { download: "everyone" },
            catalog: { published: true, visibility: "public" },
          },
        },
      });
    const first = await prisma.chapter.create({
        data: {
          projectId: book.id,
          title: "Глава 1",
          kind: "chapter",
          orderIndex: 1,
        },
      }),
      next = await prisma.chapter.create({
        data: {
          projectId: book.id,
          title: "Глава 2",
          kind: "chapter",
          orderIndex: 2,
        },
      });
    const ref: string = randomUUID();
    const content = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "directoryReference",
              attrs: {
                id: ref,
                tableId: "table",
                rowId: "row",
                label: "Row",
                fields: ["public", "private", "future"],
              },
            },
          ],
        },
      ],
    };
    await prisma.chapter.update({ where: { id: first.id }, data: { content } });
    await prisma.project.update({
      where: { id: world.id },
      data: {
        settings: {
          worldTables: [
            {
              id: "table",
              title: "World QA",
              titleColumnId: "public",
              columns: [
                { id: "public", name: "Public", kind: "text" },
                { id: "private", name: "Private", kind: "text" },
                { id: "future", name: "Future", kind: "text" },
              ],
              rows: [
                {
                  id: "row",
                  cells: {
                    public: "VISIBLE_WORLD_VALUE",
                    private: "SECRET_NEVER_PUBLIC",
                    future: "FUTURE_VALUE",
                  },
                  readerVisibility: { private: "private", future: next.id },
                },
              ],
            },
          ],
        },
      },
    });
    const card = await app.inject({
      method: "GET",
      url:
        "/api/catalog/books/" +
        book.id +
        "/chapters/" +
        first.id +
        "/directory/" +
        ref,
    });
    assert.equal(card.statusCode, 200, card.body);
    assert.ok(card.body.includes("VISIBLE_WORLD_VALUE"));
    assert.ok(
      !card.body.includes("SECRET_NEVER_PUBLIC") &&
        !card.body.includes("FUTURE_VALUE"),
    );
    const dl = await app.inject({
      method: "GET",
      url: "/api/catalog/books/" + book.id + "/download",
    });
    assert.equal(dl.statusCode, 200, dl.body.slice(0, 100));
    const zip = await JSZip.loadAsync(dl.rawPayload);
    let html = "";
    for (const file of Object.values(zip.files))
      if (file.name.endsWith(".xhtml")) html += await file.async("string");
    assert.ok(html.includes("VISIBLE_WORLD_VALUE"));
    assert.ok(
      !html.includes("SECRET_NEVER_PUBLIC") && !html.includes("FUTURE_VALUE"),
    );
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { origin },
      payload: { email, password },
    });
    assert.equal(login.statusCode, 200);
    const cookie = login.cookies.map((c) => c.name + "=" + c.value).join("; ");
    const own = await app.inject({
      method: "POST",
      url: "/api/projects/" + book.id + "/export",
      headers: { origin, cookie },
      payload: { format: "json" },
    });
    assert.equal(own.statusCode, 200, own.body);
    assert.ok(own.body.includes("SECRET_NEVER_PUBLIC"));
    assert.ok(own.body.includes("FUTURE_VALUE"));
    const missing = structuredClone(content);
    missing.content[0]!.content[0]!.attrs.rowId = "missing";
    await prisma.chapter.update({
      where: { id: first.id },
      data: { content: missing },
    });
    const rejected = await app.inject({
      method: "POST",
      url: "/api/projects/" + book.id + "/export",
      headers: { origin, cookie },
      payload: { format: "epub" },
    });
    assert.equal(rejected.statusCode, 422);
    assert.ok(rejected.body.includes("строка"));
    missing.content[0]!.content[0]!.attrs.id = "not-a-valid-reference";
    await prisma.chapter.update({
      where: { id: first.id },
      data: { content: missing },
    });
    const malformed = await app.inject({
      method: "POST",
      url: "/api/projects/" + book.id + "/export",
      headers: { origin, cookie },
      payload: { format: "epub" },
    });
    assert.equal(malformed.statusCode, 422);
  } finally {
    await prisma.project.deleteMany({
      where: { ownerId: id, universeId: { not: null } },
    });
    await prisma.user.deleteMany({
      where: { id, email, name: "Directory export QA" },
    });
    await app.close();
    await prisma.$disconnect();
  }
});
