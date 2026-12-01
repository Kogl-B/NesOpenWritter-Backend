import test from "node:test";
import assert from "node:assert/strict";
import {
  inheritTemplate,
  characterTemplate,
  narrativeOrder,
  effectSchema,
} from "./systemWorkbench.js";
test("three-way template merges unchanged parameters and preserves only individual overrides", () => {
  const old = [
      {
        id: "hp",
        params: [
          { key: "hp", base: 100 },
          { key: "mp", base: 50 },
        ],
      },
    ],
    current = [
      {
        id: "hp",
        params: [
          { key: "hp", base: 150 },
          { key: "mp", base: 50 },
        ],
      },
    ],
    next = [
      {
        id: "hp",
        params: [
          { key: "hp", base: 120 },
          { key: "mp", base: 80 },
          { key: "speed", base: 5 },
        ],
      },
    ];
  const result = inheritTemplate(current, old, next);
  assert.deepEqual(result.value, [
    {
      id: "hp",
      params: [
        { key: "hp", base: 150 },
        { key: "mp", base: 80 },
        { key: "speed", base: 5 },
      ],
    },
  ]);
  assert.equal(result.conflicts.length, 1);
  assert.match(result.conflicts[0]!, /hp.*base/);
});
test("character copy excludes identity, relations, journal and active effects", () => {
  const copy = characterTemplate({
    id: "old",
    projectId: "world",
    name: "Герой",
    biography: "История",
    portraitPath: "/uploads/hero.webp",
    ledger: [1],
    outgoingRelations: [1],
    metadata: {
      systemEffects: [{ key: "hp" }],
      systemTemplate: { id: "old" },
      portraitShape: "square",
    },
  });
  assert.equal(copy.id, undefined);
  assert.equal(copy.ledger, undefined);
  assert.equal(copy.outgoingRelations, undefined);
  assert.equal(copy.metadata.systemEffects, undefined);
  assert.equal(copy.portraitPath, "/uploads/hero.webp");
});
test("narrative order respects chapters with and without scenes and two books", () => {
  const rows = [
    { id: "b", parentId: null, projectId: "book1", orderIndex: 1 },
    { id: "a2", parentId: "a", projectId: "book1", orderIndex: 1 },
    { id: "a", parentId: null, projectId: "book1", orderIndex: 0 },
    { id: "a1", parentId: "a", projectId: "book1", orderIndex: 0 },
    { id: "c", parentId: null, projectId: "book2", orderIndex: 0 },
  ];
  assert.deepEqual(narrativeOrder(rows), ["a", "a1", "a2", "b", "c"]);
});
test("effect input rejects invalid math and invalid durations", () => {
  assert.equal(
    effectSchema.safeParse({
      id: "x",
      name: "X",
      kind: "buff",
      key: "hp",
      operation: "add",
      value: Infinity,
    }).success,
    false,
  );
  assert.equal(
    effectSchema.safeParse({
      id: "x",
      name: "X",
      kind: "buff",
      key: "hp",
      operation: "add",
      value: 1,
      durationMinutes: -1,
    }).success,
    false,
  );
});

test("effect boundaries use fictional time and chapter/event order, never wall-clock time", async () => {
  const { activeEffectsAt } = await import("./systemWorkbench.js");
  const e = effectSchema.parse({
    id: "clock",
    name: "Зелье",
    kind: "buff",
    key: "hp",
    operation: "add",
    value: 10,
    startMinute: 5,
    durationMinutes: 10,
    startChapterId: "a",
    endChapterId: "c",
    startEventId: "e1",
    endEventId: "e3",
  });
  assert.equal(activeEffectsAt([e], { minute: 4 }).length, 0);
  assert.equal(
    activeEffectsAt([e], {
      minute: 5,
      chapterId: "b",
      chapterIds: ["a", "b", "c"],
      eventId: "e2",
      eventIds: ["e1", "e2", "e3"],
    }).length,
    1,
  );
  assert.equal(activeEffectsAt([e], { minute: 15 }).length, 0);
  assert.equal(
    activeEffectsAt([e], {
      minute: 8,
      chapterId: "c",
      chapterIds: ["a", "b", "c"],
    }).length,
    0,
  );
  assert.equal(
    activeEffectsAt([e], {
      minute: 8,
      eventId: "e3",
      eventIds: ["e1", "e2", "e3"],
    }).length,
    0,
  );
  assert.equal(
    activeEffectsAt([{ ...e, durationMinutes: null }], { minute: 4 }).length,
    0,
  );
});
