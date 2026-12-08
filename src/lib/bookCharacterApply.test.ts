import test from "node:test";
import assert from "node:assert/strict";
import { writeBookExtraction } from "./bookExtractionApply.js";
const empty = { characters: [], events: [], materials: [], tables: [] };
function memory() {
  const state = { people: [] as any[], events: [] as any[], settings: {} };
  let serial = 0;
  let current: any;
  const tx: any = {
    chapter: { findFirst: async () => current, findMany: async () => [] },
    $queryRaw: async () => [{ settings: state.settings }],
    character: {
      findMany: async () => structuredClone(state.people),
      create: async ({ data }: any) => {
        const p = {
          id: "p" + ++serial,
          status: "alive",
          ...structuredClone(data),
        };
        state.people.push(p);
        return structuredClone(p);
      },
      update: async ({ where, data }: any) => {
        const p = state.people.find((p) => p.id === where.id);
        Object.assign(p, structuredClone(data));
        return structuredClone(p);
      },
    },
    timelineEvent: {
      findFirst: async () => null,
      create: async ({ data }: any) => {
        state.events.push(data);
        return data;
      },
    },
    project: {
      update: async ({ data }: any) => {
        state.settings = structuredClone(data.settings);
        return data;
      },
    },
  };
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
  return {
    state,
    async apply(order: number, source: string, characters: any[]) {
      current = {
        id: "chapter" + order,
        orderIndex: order,
        title: "Глава" + order,
        content: {
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: source }] },
          ],
        },
      };
      return writeBookExtraction(
        tx,
        {
          id: "job" + order,
          projectId: "book",
          request: { sourceChapterId: current.id, context: source },
          result: {
            qualityVersion: 4,
            extraction: { ...empty, characters: evidence(characters) },
          },
        },
        "root",
      );
    },
  };
}
const c = (name: string, key: string, quote: string, extra: any = {}) => ({
  name,
  identityKey: key,
  quote,
  aliases: [],
  ...extra,
});
test("regression: book identity, cumulative facts, death and out-of-order layers", async () => {
  for (const order of [
    [1, 2, 3],
    [3, 1, 2],
  ]) {
    const m = memory();
    const source1 =
      "Каштанка жила у Луки Александрыча. Гусь Иван Иваныч жил в доме.";
    const source2 =
      "Каштанку назвали Тётка. Незнакомец учил собаку. Иван Иваныч ел горох.";
    const source3 = "Тётка спит. Незнакомец грустит. Иван Иваныч умер.";
    const chapters: any = {
      1: [
        source1,
        [
          c("Каштанка", "dog", source1, {
            biography: { text: "Жила у столяра.", quote: source1 },
          }),
          c("Лука Александрыч", "carpenter", source1),
          c("Иван Иваныч", "goose", source1),
        ],
      ],
      2: [
        source2,
        [
          c("Каштанка", "dog", source2, {
            aliases: ["Тётка"],
            aliasEvidence: [
              { alias: "Тётка", kind: "nickname", quote: source2 },
            ],
            biography: { text: "Стала цирковой собакой.", quote: source2 },
          }),
          c("Незнакомец", "trainer", source2),
          c("Иван Иваныч", "goose", source2),
        ],
      ],
      3: [
        source3,
        [
          c("Тётка", "dog", source3),
          c("Незнакомец", "trainer", source3),
          c("Иван Иваныч", "goose", source3, {
            state: { value: "dead", quote: "Иван Иваныч умер." },
            biography: { text: "Умер.", quote: "Иван Иваныч умер." },
          }),
        ],
      ],
    };
    for (const n of order) await m.apply(n, chapters[n][0], chapters[n][1]);
    assert.equal(m.state.people.length, 4);
    const dog = m.state.people.find((p) =>
      p.metadata.bookIdentityKeys.some((k: any) => k.key === "dog"),
    );
    assert(dog.biography.includes("Жила у столяра."));
    assert(dog.biography.includes("Стала цирковой собакой."));
    assert.equal(
      m.state.people.find((p) => p.name === "Иван Иваныч").status,
      "dead",
    );
  }
});
test("author changes remain intact when later AI facts arrive", async () => {
  const m = memory();
  await m.apply(1, "Иван пришёл.", [
    c("Иван", "ivan", "Иван пришёл.", {
      biography: { text: "Пришёл.", quote: "Иван пришёл." },
    }),
  ]);
  const p = m.state.people[0];
  p.biography = "Авторский текст";
  p.status = "missing";
  await m.apply(2, "Иван умер.", [
    c("Иван", "ivan", "Иван умер.", {
      biography: { text: "Умер.", quote: "Иван умер." },
      state: { value: "dead", quote: "Иван умер." },
    }),
  ]);
  assert.equal(m.state.people[0].biography, "Авторский текст");
  assert.equal(m.state.people[0].status, "missing");
  assert.equal(m.state.people[0].metadata.bookFacts.length, 2);
});
