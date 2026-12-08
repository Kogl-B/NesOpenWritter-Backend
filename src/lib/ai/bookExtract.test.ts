import { test } from "node:test";
import assert from "node:assert/strict";
import { checkedBookExtraction } from "./bookExtract.js";
const source = "Иван пришёл в город. Он носил красный плащ.",
  valid = {
    characters: [
      {
        name: "Иван",
        quote: "Иван пришёл в город.",
        appearance: { text: "Красный плащ", quote: "Он носил красный плащ." },
      },
    ],
    events: [],
    materials: [],
    tables: [],
  };
test("facts require real quotes, optional unknown descriptions stay empty", () => {
  const result = checkedBookExtraction(JSON.stringify(valid), source);
  assert.equal(result.characters[0]?.appearance?.text, "Красный плащ");
  assert.equal(result.characters[0]?.habits, undefined);
});
test("invented evidence and malformed rows are refused", () => {
  assert.throws(() =>
    checkedBookExtraction(
      JSON.stringify({
        ...valid,
        characters: [{ name: "Иван", quote: "Иван носил меч." }],
      }),
      source,
    ),
  );
  assert.throws(() =>
    checkedBookExtraction(
      JSON.stringify({
        ...valid,
        tables: [
          {
            title: "Места",
            columns: ["Название"],
            rows: [
              { cells: ["Город", "Дворец"], quote: "Иван пришёл в город." },
            ],
          },
        ],
      }),
      source,
    ),
  );
});

test("typography and printed stress are reanchored without accepting substituted words", () => {
  const v = {
    ...valid,
    characters: [{ name: "Иван", quote: "Иван пришёл в город" }],
  };
  assert.doesNotThrow(() =>
    checkedBookExtraction(JSON.stringify(v), "Ива́н пришёл в го́род."),
  );
  assert.throws(() =>
    checkedBookExtraction(
      JSON.stringify({
        ...v,
        characters: [{ name: "Иван", quote: "Иван ушёл в город" }],
      }),
      source,
    ),
  );
});
