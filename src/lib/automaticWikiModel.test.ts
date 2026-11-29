import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertWikiProjection,
  buildWiki,
  keyOf,
  searchWiki,
  summarizeWiki,
  wikiImage,
  type WikiInput,
  type WikiSource,
} from "./automaticWikiModel.js";
const sources = new Set<WikiSource>([
  "world",
  "characters",
  "cartographer",
  "wiki",
  "items",
]);
const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
function fixture(): WikiInput {
  return {
    project: {
      id: "root",
      name: "Мир",
      updatedAt: new Date("2026-11-29"),
      settings: {
        worldTables: [
          {
            id: "atlas:one",
            title: "Аномалии",
            columns: [
              { id: "name", name: "Название", kind: "text" },
              { id: "body", name: "Описание", kind: "text" },
              { id: "picture", name: "Фото", kind: "photo" },
              { id: "hero", name: "Герой", kind: "character" },
              { id: "item", name: "Предмет", kind: "item" },
            ],
            rows: [
              {
                id: "lift/1",
                cells: {
                  name: "Лифт",
                  body: "Редкий Аэрит. Исследовал Северин.",
                  picture: image,
                  hero: "hero",
                  item: "key",
                },
              },
            ],
          },
        ],
      },
    },
    characters: [
      {
        id: "hero",
        name: "Северин",
        portraitPath: "/api/photos/portrait",
        biography: "Побывал в Долине ветров.",
        gender: "male",
        status: "alive",
        dateOfBirth: "1200",
        metadata: { profession: "Картограф" },
        updatedAt: new Date("2026-11-29"),
      },
    ],
    locations: [
      { id: "valley", name: "Долина ветров", description: "Дом Северина" },
    ],
    maps: [
      {
        id: "contour",
        name: "Контур долины",
        locationId: "valley",
        geometry: {
          points: [
            [1, 2],
            [3, 4],
          ],
        },
        kind: "line",
      },
    ],
    drawings: [],
    pages: [
      { id: "page", title: "История мира", content: "Впервые обнаружен Лифт." },
    ],
    relations: [],
    items: [{ id: "key", name: "Ключ", description: "Старинный ключ" }],
  };
}
test("creates a separate stable article for every table row and resolves permitted references", () => {
  const a = buildWiki(fixture(), sources);
  const row = a.find((x) => x.kind === "row")!;
  assert.equal(row.title, "Лифт");
  assert.equal(row.key, keyOf("row", "atlas:one", "lift/1"));
  assert.equal(row.images[0]?.url, image);
  assert.equal(row.fields.find((f) => f.label === "Герой")?.value, "Северин");
  assert.equal(row.fields.find((f) => f.label === "Предмет")?.value, "Ключ");
  assert.ok(row.related.some((l) => l.title === "Северин"));
  assert.equal(summarizeWiki(row).hasImage, true);
  assert.equal(JSON.stringify(summarizeWiki(row)).includes("base64"), false);
});
test("preserves portrait, dates, gender, custom fields, world photos and geographic geometry", () => {
  const a = buildWiki(fixture(), sources),
    hero = a.find((a) => a.kind === "character")!;
  assert.equal(hero.images[0]?.url, "/api/photos/portrait");
  assert.equal(hero.fields.find((f) => f.label === "Пол")?.value, "Мужской");
  assert.equal(
    hero.fields.find((f) => f.label === "Дата рождения")?.value,
    "1200",
  );
  assert.equal(
    hero.fields.find((f) => f.label === "Занятие")?.value,
    "Картограф",
  );
  assert.deepEqual(a.find((a) => a.kind === "map")?.geometry, [
    [1, 2],
    [3, 4],
  ]);
});
test("searches names, table cell descriptions and categories with Russian case and yo normalization", () => {
  const a = buildWiki(fixture(), sources);
  assert.equal(searchWiki(a, "аэрит").length, 1);
  assert.equal(searchWiki(a, "исследовал северин")[0]?.title, "Лифт");
  assert.equal(searchWiki(a, "", "Аномалии").length, 1);
  assert.equal(searchWiki(a, "не существует").length, 0);
});
test("excludes hidden source identities, references and backlinks", () => {
  const a = buildWiki(fixture(), new Set(["world"]));
  assert.equal(a.length, 1);
  assert.ok(
    !a[0]!.fields.some((f) => f.label === "Герой" || f.label === "Предмет"),
  );
  assert.equal(a[0]!.related.length, 0);
  assert.equal(JSON.stringify(a).includes("portrait"), false);
});
test("accepts supported raster media and rejects executable and protocol relative URLs", () => {
  for (const v of [image, "/api/photos/a", "https://example.test/a.webp"])
    assert.equal(wikiImage(v), v);
  for (const v of [
    "javascript:alert(1)",
    "//evil.test/image",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "/\\evil.test/a",
  ])
    assert.equal(wikiImage(v), null);
});
test("detects a missing row or duplicate article key and emits a critical invariant once", () => {
  const a = buildWiki(fixture(), sources),
    codes: string[] = [];
  assert.throws(
    () =>
      assertWikiProjection(
        a.filter((v) => v.kind !== "row"),
        1,
        (c) => codes.push(c),
      ),
    /WIKI_PROJECTION_INVARIANT/,
  );
  assert.deepEqual(codes, ["WIKI_PROJECTION_INVARIANT"]);
  codes.length = 0;
  assert.throws(
    () => assertWikiProjection([...a, a[0]!], 1, (c) => codes.push(c)),
    /WIKI_PROJECTION_INVARIANT/,
  );
  assert.equal(codes.length, 1);
  codes.length = 0;
  assertWikiProjection(a, 1, (c) => codes.push(c));
  assert.equal(codes.length, 0);
});
test("property: row identities and complete article count survive punctuation, ordering and long tables", () => {
  for (let seed = 0; seed < 24; seed++) {
    const f = fixture();
    const table = (f.project.settings as { worldTables: { rows: unknown[] }[] })
      .worldTables[0]!;
    const count = seed * 17 + 1;
    table.rows = Array.from({ length: count }, (_, i) => ({
      id: "id:" + seed + "/" + i,
      cells: { name: "Материал " + i, body: "Описание " + i },
    }));
    const a = buildWiki(f, sources);
    assert.equal(a.filter((a) => a.kind === "row").length, count);
    assert.equal(new Set(a.map((a) => a.key)).size, a.length);
    table.rows.reverse();
    assert.deepEqual(
      buildWiki(f, sources).map((a) => a.key),
      a.map((a) => a.key),
    );
  }
});
