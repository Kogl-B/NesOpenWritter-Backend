import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
test("AI layers: draft, atomic apply, idempotency, protected undo/reapply, references, dependencies, permissions and pagination", async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert(
    ["localhost", "127.0.0.1"].includes(url.hostname) && url.port === "5434",
  );
  url.searchParams.set("connection_limit", "4");
  process.env.DATABASE_URL = url.href;
  Object.assign(process.env, {
    NODE_ENV: "test",
    LOG_LEVEL: "fatal",
    OW_LOCAL_BACKGROUND: "false",
    SENTRY_DSN: "",
    FRONTEND_URL: "http://127.0.0.1:5173",
    BETTER_AUTH_URL: "http://127.0.0.1:5173",
  });
  const { prisma } = await import("./prisma.js"),
    { buildApp } = await import("../app.js"),
    { auth } = await import("./auth.js"),
    { serializeSignedCookie } = await import("better-call");
  const { prepareBookExtractionLayer } = await import("./bookAiLayers.js");
  const { CLIENT_INVARIANT_CODES } = await import("./invariantFailure.js");
  assert(CLIENT_INVARIANT_CODES.has("AI_LAYER_LIST_INVALID"));
  const app = await buildApp(),
    userId = "qa-ai-layers-tm-57uop-" + randomUUID(),
    viewerId = userId + "-viewer",
    foreignId = userId + "-foreign";
  try {
    await prisma.user.createMany({
      data: [userId, viewerId, foreignId].map((id) => ({
        id,
        name: "Слои QA",
        email: id + "@example.invalid",
        emailVerified: true,
        accountStatus: "regular",
        aiBalanceCents: 1000,
      })),
    });
    const ctx = await auth.$context;
    async function cookieFor(id: string) {
      const s = await ctx.internalAdapter.createSession(id, false);
      return (
        await serializeSignedCookie(
          ctx.authCookies.sessionToken.name,
          s.token,
          ctx.secret,
          { path: "/" },
        )
      ).split(";")[0]!;
    }
    const cookie = await cookieFor(userId),
      viewerCookie = await cookieFor(viewerId),
      foreignCookie = await cookieFor(foreignId);
    const root = await prisma.project.create({
        data: {
          ownerId: userId,
          name: "Мир слоёв",
          settings: { worldTables: [], authorNote: "Сохранить" },
        },
      }),
      book = await prisma.project.create({
        data: { ownerId: userId, name: "Книга слоёв", universeId: root.id },
      });
    const source =
      "Анна встретила Лару у маяка. Лара принесла медный ключ. Анна пьёт чай.";
    const content = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: source }] },
      ],
    };
    const chapter = await prisma.chapter.create({
      data: {
        projectId: book.id,
        title: "Глава 1",
        kind: "chapter",
        orderIndex: 0,
        content,
      },
    });
    const original = await prisma.character.create({
      data: {
        projectId: root.id,
        name: "Анна",
        biography: null,
        metadata: {
          createdAt: "Авторская метка",
          descriptions: { appearance: "Ручная внешность" },
        },
      },
    });
    const evidence = (v: any): any =>
      Array.isArray(v)
        ? v.map(evidence)
        : v && typeof v === "object"
          ? {
              ...Object.fromEntries(
                Object.entries(v).map(([k, x]) => [k, evidence(x)]),
              ),
              ...("quote" in v ? { sourceId: "s1" } : {}),
            }
          : v;
    const extraction = {
      characters: [
        {
          name: "Анна",
          aliases: [],
          quote: "Анна встретила Лару у маяка.",
          biography: {
            text: "Пришла к маяку.",
            quote: "Анна встретила Лару у маяка.",
          },
          habits: { text: "Пьёт чай.", quote: "Анна пьёт чай." },
        },
        {
          name: "Лара",
          aliases: [],
          quote: "Лара принесла медный ключ.",
          biography: {
            text: "Принесла ключ.",
            quote: "Лара принесла медный ключ.",
          },
        },
      ],
      events: [
        {
          name: "Встреча у маяка",
          description: "Анна встретила Лару.",
          at: "",
          quote: "Анна встретила Лару у маяка.",
          characters: ["Анна", "Лара"],
          participants: [
            { name: "Анна", quote: "Анна встретила Лару у маяка." },
            { name: "Лара", quote: "Анна встретила Лару у маяка." },
          ],
        },
      ],
      materials: [
        {
          title: "Маяк",
          text: "Место встречи.",
          quote: "Анна встретила Лару у маяка.",
        },
      ],
      tables: [
        {
          title: "Находки",
          columns: ["Предмет"],
          rows: [
            { cells: ["Медный ключ"], quote: "Лара принесла медный ключ." },
          ],
        },
      ],
    };
    const job = await prisma.aiJob.create({
      data: {
        userId,
        projectId: book.id,
        kind: "text",
        status: "done",
        request: {
          purpose: "book-extract",
          sourceChapterId: chapter.id,
          context: source,
        },
        result: {
          qualityVersion: 4,
          extraction: evidence(extraction),
          billing: { chargedCents: 0 },
        },
        finishedAt: new Date(),
      },
    });
    const path = `/api/projects/${book.id}/ai-change-layers/${job.id}`;
    const req = (action: string, revision: number, c = cookie) =>
      app.inject({
        method: "POST",
        url: path + "/" + action,
        headers: { cookie: c, origin: "http://127.0.0.1:5173" },
        payload: { revision },
      });
    const list = (c = cookie, cursor?: string) =>
      app.inject({
        method: "GET",
        url:
          `/api/projects/${book.id}/ai-change-layers` +
          (cursor ? "?cursor=" + cursor : ""),
        headers: { cookie: c },
      });
    const pendingJob = await prisma.aiJob.create({
      data: {
        userId,
        projectId: book.id,
        kind: "text",
        status: "running",
        request: { purpose: "book-extract" },
      },
    });
    assert.equal((await list()).json().pending, 1);
    await prisma.aiJob.delete({ where: { id: pendingJob.id } });
    assert.equal((await list()).json().pending, 0);
    const older = await prisma.aiJob.create({
      data: {
        userId,
        projectId: book.id,
        kind: "text",
        status: "done",
        createdAt: new Date("2000-01-01"),
        request: {
          purpose: "book-extract",
          sourceChapterId: chapter.id,
          context: source,
        },
        result: { qualityVersion: 4, extraction: evidence(extraction) },
      },
    });
    const superseded = await app.inject({
      method: "POST",
      url: `/api/projects/${book.id}/ai-change-layers/${older.id}/apply`,
      headers: { cookie, origin: "http://127.0.0.1:5173" },
      payload: { revision: 0 },
    });
    assert.equal(superseded.statusCode, 409, superseded.body);
    assert.equal(superseded.json().code, "AI_LAYER_SUPERSEDED");
    const draft = await prepareBookExtractionLayer(userId, job.id);
    assert.equal(draft.state, "draft");
    assert.equal(
      await prisma.character.count({ where: { projectId: root.id } }),
      1,
    );
    assert.equal(
      await prisma.timelineEvent.count({ where: { projectId: root.id } }),
      0,
    );
    const applied = await Promise.all([req("apply", 0), req("apply", 0)]);
    assert(
      applied.every((r) => r.statusCode === 200),
      applied.map((r) => r.body).join("\n"),
    );
    console.log("PASS concurrent apply");
    let layer = applied[0]!.json().layer;
    assert.equal(layer.state, "applied");
    assert.equal(layer.revision, 1);
    assert(layer.changes.length >= 5);
    assert.equal(
      await prisma.character.count({ where: { projectId: root.id } }),
      2,
    );
    console.log("PASS draft and atomic creation");
    const created = await prisma.character.findFirstOrThrow({
      where: { projectId: root.id, name: "Лара" },
    });
    let author = await prisma.character.findUniqueOrThrow({
      where: { id: original.id },
    });
    assert.equal(
      (author.metadata as any).descriptions.appearance,
      "Ручная внешность",
    );
    await prisma.character.update({
      where: { id: original.id },
      data: { faction: "Ручная фракция" },
    });
    let r = await req("revert", 1);
    assert.equal(r.statusCode, 200, r.body);
    layer = r.json().layer;
    assert.equal(layer.state, "reverted");
    author = await prisma.character.findUniqueOrThrow({
      where: { id: original.id },
    });
    assert.equal(author.faction, "Ручная фракция");
    assert.equal(author.biography, null);
    assert.equal((author.metadata as any).createdAt, "Авторская метка");
    assert.equal((author.metadata as any).descriptions.habits, undefined);
    assert.equal(
      await prisma.character.count({ where: { id: created.id } }),
      0,
    );
    assert.equal(
      await prisma.timelineEvent.count({ where: { projectId: root.id } }),
      0,
    );
    console.log("PASS safe undo with unrelated author data");
    assert.equal((await req("revert", 1)).statusCode, 200);
    r = await req("apply", 2);
    assert.equal(r.statusCode, 200, r.body);
    assert(await prisma.character.findUnique({ where: { id: created.id } }));
    await prisma.character.update({
      where: { id: original.id },
      data: { biography: "Ручная правка поверх ИИ" },
    });
    r = await req("revert", 3);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().code, "AI_LAYER_CONFLICT");
    assert(r.json().details.conflicts.length);
    assert.equal(
      await prisma.timelineEvent.count({ where: { projectId: root.id } }),
      1,
    );
    assert.equal(
      (await prisma.aiJob.findUniqueOrThrow({ where: { id: job.id } }))
        .result &&
        (
          (await prisma.aiJob.findUniqueOrThrow({ where: { id: job.id } }))
            .result as any
        ).aiLayer.state,
      "applied",
    );
    await prisma.character.update({
      where: { id: original.id },
      data: { biography: "Пришла к маяку." },
    });
    const item = await prisma.item.create({
      data: {
        projectId: root.id,
        name: "Ручной предмет",
        currentOwnerId: created.id,
      },
    });
    r = await req("revert", 3);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(
      (await prisma.item.findUniqueOrThrow({ where: { id: item.id } }))
        .currentOwnerId,
      created.id,
    );
    await prisma.item.delete({ where: { id: item.id } });
    await prisma.chapter.update({
      where: { id: chapter.id },
      data: {
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: source + " " + created.id }],
            },
          ],
        },
      },
    });
    assert.equal((await req("revert", 3)).statusCode, 409);
    await prisma.chapter.update({
      where: { id: chapter.id },
      data: { content },
    });
    await prisma.projectCollaborator.create({
      data: {
        projectId: root.id,
        userId: viewerId,
        role: "viewer",
        status: "active",
      },
    });
    assert.equal((await list(viewerCookie)).statusCode, 200);
    assert.equal((await req("revert", 3, viewerCookie)).statusCode, 403);
    assert.equal((await list(foreignCookie)).statusCode, 404);
    assert.equal((await req("revert", 3, foreignCookie)).statusCode, 403);
    console.log("PASS manual conflict, references and access");
    const source2 = "Лара пьёт кофе.",
      chapter2 = await prisma.chapter.create({
        data: {
          projectId: book.id,
          title: "Глава 2",
          kind: "chapter",
          orderIndex: 1,
          content: {
            type: "doc",
            content: [
              { type: "paragraph", content: [{ type: "text", text: source2 }] },
            ],
          },
        },
      });
    const job2 = await prisma.aiJob.create({
      data: {
        userId,
        projectId: book.id,
        kind: "text",
        status: "done",
        request: {
          purpose: "book-extract",
          sourceChapterId: chapter2.id,
          context: source2,
        },
        result: {
          qualityVersion: 4,
          extraction: {
            characters: [
              {
                name: "Лара",
                aliases: [],
                quote: source2,
                sourceId: "s1",
                habits: { text: "Кофе.", quote: source2, sourceId: "s1" },
              },
            ],
            events: [],
            materials: [],
            tables: [],
          },
        },
      },
    });
    await prepareBookExtractionLayer(userId, job2.id);
    const request2 = (action: string, revision: number) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${book.id}/ai-change-layers/${job2.id}/${action}`,
        headers: { cookie, origin: "http://127.0.0.1:5173" },
        payload: { revision },
      });
    assert.equal((await request2("discard", 0)).statusCode, 200);
    assert.equal((await request2("apply", 1)).statusCode, 200);
    assert.equal((await req("revert", 3)).statusCode, 409);
    r = await request2("revert", 2);
    assert.equal(r.statusCode, 200, r.body);
    r = await req("revert", 3);
    assert.equal(r.statusCode, 200, r.body);
    await prisma.chapter.update({
      where: { id: chapter.id },
      data: {
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "Изменённый исходник" }],
            },
          ],
        },
      },
    });
    const stale = await prisma.aiJob.create({
      data: {
        userId,
        projectId: book.id,
        kind: "text",
        status: "done",
        request: {
          purpose: "book-extract",
          sourceChapterId: chapter.id,
          context: source,
        },
        result: { extraction },
      },
    });
    const staleResponse = await app.inject({
      method: "POST",
      url: `/api/projects/${book.id}/ai-change-layers/${stale.id}/apply`,
      headers: { cookie, origin: "http://127.0.0.1:5173" },
      payload: { revision: 0 },
    });
    assert.equal(staleResponse.statusCode, 409, staleResponse.body);
    assert.equal(
      await prisma.character.count({ where: { projectId: root.id } }),
      1,
    );
    const legacy = await prisma.aiJob.create({
      data: {
        userId,
        projectId: book.id,
        kind: "text",
        status: "done",
        request: { purpose: "book-extract" },
        result: { extraction, applied: { charactersCreated: 1 } },
      },
    });
    const legacyResponse = await app.inject({
      method: "POST",
      url: `/api/projects/${book.id}/ai-change-layers/${legacy.id}/revert`,
      headers: { cookie, origin: "http://127.0.0.1:5173" },
      payload: { revision: 0 },
    });
    assert.equal(legacyResponse.statusCode, 409);
    assert.equal(legacyResponse.json().code, "AI_LAYER_LEGACY");
    await prisma.aiJob.createMany({
      data: Array.from({ length: 53 }, () => ({
        id: randomUUID(),
        userId,
        projectId: book.id,
        kind: "text",
        status: "done",
        request: { purpose: "book-extract" },
        result: { extraction },
        createdAt: new Date("2026-01-01T00:00:00Z"),
      })),
    });
    const one = (await list()).json(),
      two = (await list(cookie, one.next)).json();
    const allIds = [...one.layers, ...two.layers].map((x: any) => x.id);
    assert.equal(new Set(allIds).size, allIds.length);
    assert.equal(allIds.length, 58);
    assert.equal(two.next, null);
    const final = await prisma.project.findUniqueOrThrow({
      where: { id: root.id },
    });
    assert.equal((final.settings as any).authorNote, "Сохранить");
    assert.equal((final.settings as any).worldTables.length, 0);
    assert.equal(await prisma.appErrorReport.count({ where: { userId } }), 0);
  } finally {
    await prisma.user.deleteMany({
      where: { id: { in: [userId, viewerId, foreignId] } },
    });
    assert.equal(
      await prisma.user.count({
        where: { id: { in: [userId, viewerId, foreignId] } },
      }),
      0,
    );
    await app.close();
    await prisma.$disconnect();
  }
});
