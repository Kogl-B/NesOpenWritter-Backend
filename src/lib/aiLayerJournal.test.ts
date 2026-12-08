import { test } from "node:test";
import assert from "node:assert/strict";
import {
  journal,
  transform,
  assertProjection,
  assertLayerChanges,
  LayerConflict,
  type LayerSnapshot,
} from "./aiLayerJournal.js";
const base = (): LayerSnapshot => ({
  characters: [
    {
      id: "one",
      name: "Автор",
      biography: null,
      metadata: { descriptions: { appearance: "Ручная внешность" } },
    },
  ],
  events: [],
  tables: [],
});
function next(before: LayerSnapshot) {
  const s = structuredClone(before);
  s.characters[0]!.biography = "Из ИИ";
  s.characters[0]!.metadata.descriptions.habits = "Чай";
  s.characters.push({ id: "two", name: "Новый", metadata: {} });
  s.tables.push({
    id: "t",
    title: "Материалы",
    rows: [{ id: "r", cells: { body: "Текст" } }],
  });
  return s;
}
test("apply/revert round trip preserves identities and unrelated author fields for 1000 inputs", () => {
  for (let i = 0; i < 1000; i++) {
    const b = base(),
      a = next(b);
    a.characters[0]!.biography += " " + i;
    const j = journal(b, a);
    assertProjection(transform(b, j, "apply"), a);
    const manual = structuredClone(a);
    manual.characters[0]!.faction = "Ручная " + i;
    const undone = transform(manual, j, "revert");
    assert.equal(undone.characters[0]!.faction, "Ручная " + i);
    assert.equal(undone.characters[0]!.biography, null);
    assert.equal(
      undone.characters[0]!.metadata.descriptions.appearance,
      "Ручная внешность",
    );
    assert.equal(undone.tables.length, 0);
    assertProjection(transform(undone, j, "apply"), manual);
  }
});
test("manual edits to an AI field abort atomically, input is unchanged", () => {
  const b = base(),
    a = next(b),
    j = journal(b, a);
  a.characters[0]!.biography = "Позже автором";
  const serialized = JSON.stringify(a);
  assert.throws(() => transform(a, j, "revert"), LayerConflict);
  assert.equal(JSON.stringify(a), serialized);
});
test("manual rows and edits to created records block destructive undo", () => {
  const b = base(),
    a = next(b),
    j = journal(b, a);
  a.tables[0]!.rows.push({ id: "manual", cells: { body: "Автор" } });
  assert.throws(() => transform(a, j, "revert"), LayerConflict);
  a.tables[0]!.rows.pop();
  a.characters[1]!.metadata.note = "Моя заметка";
  assert.throws(() => transform(a, j, "revert"), LayerConflict);
});
test("overlapping layers undo in dependency order", () => {
  const b = base(),
    a = next(b),
    j = journal(b, a),
    c = structuredClone(a);
  c.characters[1]!.metadata.sources = ["layerB"];
  const k = journal(a, c);
  assert.throws(() => transform(c, j, "revert"), LayerConflict);
  assertProjection(transform(transform(c, k, "revert"), j, "revert"), b);
});
test("reapply refuses a replacement character with the same name", () => {
  const b = base(),
    a = next(b),
    j = journal(b, a);
  b.characters.push({ id: "manual", name: "НОВЫЙ", metadata: {} });
  assert.throws(() => transform(b, j, "apply"), LayerConflict);
});
test("independent readback detector trips on corrupt projection, accepts healthy projection", () => {
  const b = base(),
    a = next(b),
    j = journal(b, a);
  assert.doesNotThrow(() => assertProjection(transform(b, j, "apply"), a));
  assert.throws(() => assertProjection(b, a), /AI_LAYER_JOURNAL_INVALID/);
});

test("corrupt journals trip the guard before mutation", () => {
  assert.doesNotThrow(() => assertLayerChanges(journal(base(), next(base()))));
  assert.throws(
    () =>
      assertLayerChanges([
        {
          kind: "row",
          id: "r",
          label: "bad",
          before: null,
          after: { id: "r" },
          fields: [],
        },
      ]),
    /AI_LAYER_JOURNAL_INVALID/,
  );
  assert.throws(
    () =>
      assertLayerChanges([
        {
          kind: "character",
          id: "c",
          label: "bad",
          before: {},
          after: {},
          fields: [
            {
              path: ["__proto__", "bad"],
              before: { exists: false },
              after: { exists: true, value: 1 },
            },
          ],
        },
      ]),
    /AI_LAYER_JOURNAL_INVALID/,
  );
});
import { clean, equal } from "./aiLayerJournal.js";
test("preserves JSON timestamps and detects their manual changes", () => {
  assert.equal(
    clean({ metadata: { createdAt: "Автор" } }).metadata.createdAt,
    "Автор",
  );
  assert.equal(
    equal(
      { metadata: { createdAt: "Автор" } },
      { metadata: { createdAt: "Позже" } },
    ),
    false,
  );
});
