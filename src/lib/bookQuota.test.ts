import test from "node:test";
import assert from "node:assert/strict";
import { TIERS, getTier } from "./tiers.js";
import { quotaViolation } from "./bookQuota.js";
test("tariffs cap books and only the free tariff caps universes", () => {
  assert.deepEqual(
    TIERS.map((t) => t.bookLimit),
    [3, 10, 30, 75, 150, 500, null],
  );
  assert.deepEqual(
    TIERS.map((t) => t.projectLimit),
    [1, null, null, null, null, null, null],
  );
});
test("a free universe can contain three books but cannot open a second universe", () => {
  assert.equal(
    quotaViolation(
      getTier("test"),
      { projects: 1, books: 2 },
      { projects: 0, books: 1 },
    ),
    null,
  );
  assert.equal(
    quotaViolation(
      getTier("test"),
      { projects: 1, books: 3 },
      { projects: 0, books: 1 },
    )?.code,
    "BOOK_LIMIT_REACHED",
  );
  assert.equal(
    quotaViolation(
      getTier("test"),
      { projects: 1, books: 1 },
      { projects: 1, books: 1 },
    )?.code,
    "PROJECT_LIMIT_REACHED",
  );
});
test("restoring an entire universe consumes all of its active books", () => {
  assert.equal(
    quotaViolation(
      getTier("test"),
      { projects: 0, books: 0 },
      { projects: 1, books: 4 },
    )?.code,
    "BOOK_LIMIT_REACHED",
  );
  assert.equal(
    quotaViolation(
      getTier("hobby"),
      { projects: 4, books: 8 },
      { projects: 1, books: 3 },
    )?.code,
    "BOOK_LIMIT_REACHED",
  );
});
test("existing records above a downgraded limit are retained", () => {
  assert.equal(
    quotaViolation(
      getTier("test"),
      { projects: 4, books: 20 },
      { projects: 0, books: 0 },
    ),
    null,
  );
  assert.equal(
    quotaViolation(
      getTier("test"),
      { projects: 4, books: 20 },
      { projects: 0, books: 1 },
    )?.code,
    "BOOK_LIMIT_REACHED",
  );
});
test("capacity boundary holds for every paid tariff over 1000 generated usages", () => {
  for (const t of TIERS.filter((t) => t.priceByn && t.bookLimit))
    for (let used = 0; used < 1000; used++)
      for (const add of [1, 2, 7])
        assert.equal(
          quotaViolation(
            t,
            { projects: used, books: used },
            { projects: 0, books: add },
          ) !== null,
          used + add > t.bookLimit!,
        );
});
