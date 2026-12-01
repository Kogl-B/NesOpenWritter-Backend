import test from "node:test";
import assert from "node:assert/strict";
import {
  generateDocx,
  generateEpub,
  generateFb2,
  generatePdf,
  exportPlainText,
  exportMarkdown,
} from "./bookExport.js";
import {
  parseManuscript,
  importText,
  selectedImportUnits,
  validateImportZip,
  unitsFromBlocks,
  assertImportHeadingSequence,
} from "./manuscriptImport.js";
import { parseImportFile } from "./manuscriptImportWorker.js";
const text = (text: string, marks?: any[]) => ({ type: "text", text, marks });
const para = (...content: any[]) => ({ type: "paragraph", content });
const cell = { type: "tableCell", content: [para(text("ЯЧЕЙКА ТАБЛИЦЫ"))] };
const table = {
  type: "table",
  content: [{ type: "tableRow", content: [cell] }],
};
const chapter = (id: string, title: string, content: any[]) => ({
  id,
  title,
  kind: "chapter",
  wordCount: 0,
  content: { type: "doc", content },
});
const data = {
  projectName: "Тестовая книга",
  chapters: [
    chapter("one", "Глава 1", [
      para(text("НАЧАЛО РУКОПИСИ "), text("жирный текст", [{ type: "bold" }]), {
        type: "footnoteReference",
        attrs: { id: "fn1", text: "ПОЯСНЕНИЕ автора" },
      }),
      table,
    ]),
    chapter("two", "Глава 2", [para(text("ФИНАЛ РУКОПИСИ"))]),
  ],
};
for (const [ext, make] of Object.entries({
  docx: generateDocx,
  epub: generateEpub,
  fb2: generateFb2,
  pdf: generatePdf,
  txt: exportPlainText,
  md: exportMarkdown,
}))
  test("roundtrip " + ext, async () => {
    const out = await make(data);
    const plan = await parseManuscript(
      Buffer.isBuffer(out) ? out : Buffer.from(out),
      "Книга." + ext,
    );
    const all = plan.units.map((u) => importText(u.content)).join("\n");
    for (const m of [
      "НАЧАЛО РУКОПИСИ",
      "жирный текст",
      "ФИНАЛ РУКОПИСИ",
      "ЯЧЕЙКА ТАБЛИЦЫ",
    ])
      assert.ok(all.includes(m), ext + " " + m);
    if (!["txt", "pdf"].includes(ext)) {
      assert.ok(JSON.stringify(plan).includes("ПОЯСНЕНИЕ автора"));
      assert.ok(JSON.stringify(plan).includes('"type":"bold"'));
      assert.ok(JSON.stringify(plan).includes('"type":"table"'));
    }
    if (ext === "pdf") assert.ok(plan.warnings.some((w) => w.includes("PDF")));
    if (["epub", "fb2"].includes(ext))
      assert.equal(plan.title, data.projectName);
  });
test("UTF16 and Windows1251 are decoded", async () => {
  assert.equal(
    (await parseManuscript(Buffer.from("\uFEFFПривет мир", "utf16le"), "a.txt"))
      .units[0]!.content.content![0]!.content![0]!.text,
    "Привет мир",
  );
  const x = await parseManuscript(
    Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
    "a.txt",
  );
  assert.ok(x.warnings.length);
  assert.ok(importText(x.units[0]!.content).includes("Привет"));
});
test("plain text chapter markers and flattening preserve own chapter text", async () => {
  const plan = await parseManuscript(
    Buffer.from("Глава 1\nТекст главы\nСцена 1\nТекст сцены\nГлава 2\nФинал"),
    "a.txt",
  );
  assert.equal(plan.units.length, 3);
  const flat = selectedImportUnits(plan, {
    split: true,
    structure: "chapters",
  });
  assert.equal(flat.length, 2);
  assert.ok(importText(flat[0]!.content).includes("Сцена"));
  const one = selectedImportUnits(plan, {
    split: false,
    structure: "chapters-scenes",
  });
  assert.equal(one.length, 1);
  assert.ok(importText(one[0]!.content).includes("Финал"));
});
test("invalid files and empty selection reject without producing content", async () => {
  await assert.rejects(parseManuscript(Buffer.from("x"), "a.exe"));
  await assert.rejects(parseManuscript(Buffer.alloc(0), "a.txt"));
  assert.throws(() => validateImportZip(Buffer.from("not zip")));
  const plan = await parseManuscript(Buffer.from("Текст"), "a.txt");
  assert.throws(() =>
    selectedImportUnits(plan, {
      split: true,
      structure: "chapters",
      selected: [],
    }),
  );
});
test("HTML in Markdown is sanitized and script links never enter TipTap", async () => {
  const plan = await parseManuscript(
    Buffer.from("<script>alert(1)</script>\n\n[ссылка](javascript:alert(1))"),
    "a.md",
  );
  assert.ok(!JSON.stringify(plan).includes('"href":"javascript:'));
  assert.ok(!JSON.stringify(plan).includes('"type":"script"'));
});
test("parser worker returns the same text without blocking the request thread", async () => {
  const plan = await parseImportFile(
    Buffer.from("Данные через worker"),
    "worker.txt",
  );
  assert.ok(importText(plan.units[0]!.content).includes("Данные через worker"));
});

test("raster MIME labels cannot smuggle SVG into the image decoder, including covers", async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="http://127.0.0.1/private"/></svg>',
  ).toString("base64");
  await assert.rejects(
    parseManuscript(
      Buffer.from("![picture](data:image/png;base64," + svg + ")"),
      "unsafe.md",
    ),
    /PNG, JPEG/,
  );
  await assert.rejects(
    parseManuscript(
      Buffer.from(
        '<FictionBook xmlns:l="http://www.w3.org/1999/xlink"><description><title-info><book-title>Book</book-title><coverpage><image l:href="#cover"/></coverpage></title-info></description><body><section><p>Text</p></section></body><binary id="cover" content-type="image/svg+xml">' +
          svg +
          "</binary></FictionBook>",
      ),
      "unsafe.fb2",
    ),
    /PNG, JPEG/,
  );
});

test("an empty first chapter remains a chapter before its first scene", () => {
  const heading = (level: number, title: string) => ({
    type: "heading",
    attrs: { level },
    content: [text(title)],
  });
  const result = unitsFromBlocks(
    [
      heading(1, "Chapter 1"),
      heading(2, "Scene 1"),
      para(text("Story")),
      heading(1, "Chapter 2"),
    ],
    "Book",
  );
  assert.deepEqual(
    result.units.map((u) => [u.kind, u.title]),
    [
      ["chapter", "Chapter 1"],
      ["scene", "Scene 1"],
      ["chapter", "Chapter 2"],
    ],
  );
  const single = unitsFromBlocks(
    [heading(1, "Only chapter"), heading(2, "Scene"), para(text("Story"))],
    "Book",
  );
  assert.deepEqual(
    single.units.map((u) => u.kind),
    ["chapter", "scene"],
  );
});

test("structure detector rejects a lost heading and accepts an unchanged sequence", () => {
  assert.doesNotThrow(() =>
    assertImportHeadingSequence(["Chapter", "Scene"], ["Chapter", "Scene"]),
  );
  assert.throws(
    () => assertImportHeadingSequence(["Chapter", "Scene"], ["Scene"]),
    {
      code: "MANUSCRIPT_IMPORT_STRUCTURE_INVALID",
      statusCode: 500,
      incidentCode: "MANUSCRIPT_IMPORT_STRUCTURE_INVALID",
    },
  );
});
