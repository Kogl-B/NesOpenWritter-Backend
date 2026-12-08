import { test } from "node:test";
import assert from "node:assert/strict";
import { checkedBookExtraction } from "./bookExtract.js";
import { worldContentRevision } from "../worldTableChanges.js";
test("fabricated evidence always trips the guard across varied inputs", () => {
  for (let i = 0; i < 1000; i++) {
    const source = `Герой ${i} пришёл домой.`,
      result = {
        characters: [{ name: "Герой", quote: `Герой ${i} улетел на Марс.` }],
        events: [],
        materials: [],
        tables: [],
      };
    assert.throws(() => checkedBookExtraction(JSON.stringify(result), source));
  }
});
test("revision ignores canvas position and JSON key order, detects content and rich formatting", () => {
  const t = {
    columns: [{ id: "a", name: "Имя" }],
    rows: [{ id: "r", cells: { a: "Иван", b: "текст" } }],
  };
  assert.equal(
    worldContentRevision(t),
    worldContentRevision({
      ...t,
      x: 200,
      rows: [{ cells: { b: "текст", a: "Иван" }, id: "r" }],
    }),
  );
  assert.notEqual(
    worldContentRevision(t),
    worldContentRevision({ ...t, richDocument: { type: "doc" } }),
  );
  assert.notEqual(
    worldContentRevision(t),
    worldContentRevision({ ...t, rows: [] }),
  );
});

test("critical detector writes an error and deduplicated operator notification", async () => {
  const { reportBookProcessingFailure } =
    await import("../bookProcessingFailure.js");
  const recorded: any[] = [];
  const fake = {
    appErrorReport: {
      create: async (a: any) => {
        recorded.push(a);
        return { id: "error-1" };
      },
    },
    user: { findMany: async () => [{ id: "operator" }] },
    notification: {
      createMany: async (a: any) => {
        recorded.push(a);
        return { count: 1 };
      },
    },
  };
  await reportBookProcessingFailure(
    "qa",
    "project",
    "job",
    "BOOK_EXTRACTION_INVALID",
    Error("Invalid evidence"),
    fake as any,
  );
  assert(recorded[0].data.message.includes("critical"));
  assert.equal(
    recorded[1].data[0].eventKey,
    "book-processing-error:job:BOOK_EXTRACTION_INVALID",
  );
  assert.equal(recorded[1].data[0].userId, "operator");
});

test("AI tables leave native canvas blocks and previous tables unobstructed", async () => {
  const { extractedTablePosition } = await import("../bookTablePlacement.js");
  const placed: any[] = [];
  for (let i = 0; i < 100; i++) {
    const b = extractedTablePosition({}, placed);
    assert(b.y >= 916);
    for (const a of placed)
      assert(
        b.x + b.w <= a.x ||
          a.x + a.w <= b.x ||
          b.y + b.h <= a.y ||
          a.y + a.h <= b.y,
      );
    placed.push(b);
  }
});
