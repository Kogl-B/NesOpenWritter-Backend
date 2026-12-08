import { test } from "node:test";
import assert from "node:assert/strict";
import {
  configuredBookSettings,
  cycleMembership,
} from "./bookConfiguration.js";
import { editorialBookSettings } from "./bookSettings.js";
const base = {
  avatar: "",
  appearance: {
    page: { color: "#ff0000", image: "" },
    left: { color: "", image: "" },
    right: { color: "", image: "" },
  },
  cycles: [
    { id: "one", name: "Цикл", bookIds: ["a", "b", "c"] },
    { id: "two", name: "Другая история", bookIds: ["d"] },
  ],
};
test("saving current membership does not move a book to the end", () => {
  assert.deepEqual(
    cycleMembership(base, "b", { mode: "existing", id: "one" }),
    base,
  );
});
test("moving or detaching preserves other books and backgrounds without mutating input", () => {
  const next = cycleMembership(base, "b", { mode: "existing", id: "two" });
  assert.deepEqual(
    next.cycles.map((c) => c.bookIds),
    [
      ["a", "c"],
      ["d", "b"],
    ],
  );
  assert.equal(next.appearance, base.appearance);
  assert.deepEqual(base.cycles[0]!.bookIds, ["a", "b", "c"]);
  assert.deepEqual(
    cycleMembership(next, "b", { mode: "none" }).cycles.map((c) => c.bookIds),
    [["a", "c"], ["d"]],
  );
});
test("new cycle, normalized duplicate name and foreign cycle validation", () => {
  const next = cycleMembership(base, "z", {
    mode: "new",
    name: "Новая история",
  });
  assert.equal(next.cycles.length, 3);
  assert.deepEqual(next.cycles[2]!.bookIds, ["z"]);
  assert.throws(
    () => cycleMembership(base, "z", { mode: "new", name: " ЦИКЛ " }),
    /уже есть/,
  );
  assert.throws(
    () => cycleMembership(base, "z", { mode: "existing", id: "foreign" }),
    /не найден/,
  );
});
test("repeated moves keep exactly one membership and preserve the other books", () => {
  let p = base;
  for (let i = 0; i < 1000; i++) {
    p = cycleMembership(p, "b", {
      mode: "existing",
      id: i % 2 ? "one" : "two",
    }) as typeof base;
    assert.equal(
      p.cycles.flatMap((c) => c.bookIds).filter((id) => id === "b").length,
      1,
    );
    assert.deepEqual(
      p.cycles
        .flatMap((c) => c.bookIds)
        .filter((id) => id !== "b")
        .sort(),
      ["a", "c", "d"],
    );
  }
});
test("full book settings preserve unrelated project fields and reader flags", () => {
  const input = editorialBookSettings.parse({
    name: "Новая книга",
    description: "Аннотация",
    cover: "",
    form: "novel",
    coauthors: ["Автор", ""],
    genres: ["fantasy", "", ""],
    tags: ["Мир", "Мир"],
    authorNote: "Примечание",
    status: "writing",
    adult: true,
    visibility: "members",
    download: "members",
    comments: "none",
    protectCopy: true,
  });
  const previous = {
    structure: "chapters",
    custom: { keep: true },
    readerAccess: { customPermission: true },
    catalog: { cycle: "Цикл", cycleOrder: 2, custom: "keep" },
  };
  const result = configuredBookSettings(previous, input);
  assert.equal(result.structure, "chapters");
  assert.deepEqual(result.custom, { keep: true });
  assert.equal(
    (result.readerAccess as { customPermission: boolean }).customPermission,
    true,
  );
  assert.equal((result.catalog as { cycleOrder: number }).cycleOrder, 2);
  assert.deepEqual((result.catalog as { tags: string[] }).tags, ["Мир"]);
  assert.equal((previous.catalog as { custom: string }).custom, "keep");
});

test("cycle size limit prevents storing an unreadable universe presentation", () => {
  const p = {
    avatar: "",
    cycles: [
      {
        id: "full",
        name: "Полный цикл",
        bookIds: Array.from({ length: 500 }, (_, i) => "book-" + i),
      },
    ],
  };
  assert.throws(
    () => cycleMembership(p, "new-book", { mode: "existing", id: "full" }),
    /500 книг/,
  );
  assert.equal(
    cycleMembership(p, "book-499", { mode: "existing", id: "full" }).cycles[0]!
      .bookIds.length,
    500,
  );
});
