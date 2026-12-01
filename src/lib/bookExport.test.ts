import test from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import {
  manuscriptChapters,
  exportPlainText,
  exportMarkdown,
  generateDocx,
  generateEpub,
  generatePdf,
  generateFb2,
  assertExportArchive,
  type SourceChapter,
} from "./bookExport.js";
const text = (text: string) => ({ type: "text", text });
const chapters: SourceChapter[] = [
  {
    id: "b",
    title: "Глава Б",
    kind: "chapter",
    parentId: null,
    orderIndex: 2,
    wordCount: 0,
    content: {
      type: "doc",
      content: [
        { type: "paragraph", content: [text("Глава без сцен. Финал.")] },
      ],
    },
  },
  {
    id: "a2",
    title: "Вторая сцена",
    kind: "scene",
    parentId: "a",
    orderIndex: 2,
    wordCount: 1,
    content: {
      type: "doc",
      content: [{ type: "paragraph", content: [text("Вторая сцена.")] }],
    },
  },
  {
    id: "a",
    title: "Глава А",
    kind: "chapter",
    parentId: null,
    orderIndex: 1,
    wordCount: 0,
    content: {
      type: "doc",
      content: [{ type: "paragraph", content: [text("Вступление главы.")] }],
    },
  },
  {
    id: "a1",
    title: "Первая сцена",
    kind: "scene",
    parentId: "a",
    orderIndex: 1,
    wordCount: 0,
    content: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            text("Начало "),
            { ...text("жирный"), marks: [{ type: "bold" }] },
            text(" конец."),
            {
              type: "footnoteReference",
              attrs: { id: "fn1", text: "Пояснение & проверка." },
            },
          ],
        },
      ],
    },
  },
];
const data = {
  projectName: "Книга (тест) & <проверка>",
  chapters: manuscriptChapters(chapters),
};
test("Markdown exports hierarchy, emphasis, links, lists, tables and footnotes as UTF-8 syntax", () => {
  const md = exportMarkdown(data);
  assert.match(md, /^# Книга \(тест\) &amp; &lt;проверка&gt;/);
  assert.match(md, /## Глава А/);
  assert.match(md, /### Первая сцена/);
  assert.match(md, /Начало \*\*жирный\*\* конец\.\[\^1\]/);
  assert.match(md, /\[\^1\]: Пояснение &amp; проверка\./);
  const rich = exportMarkdown({
    projectName: "Тест",
    chapters: [
      {
        ...chapters[0]!,
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  ...text("сайт"),
                  marks: [
                    {
                      type: "link",
                      attrs: { href: "https://example.com/a(b)" },
                    },
                  ],
                },
                text(" <script> *буквально* a_b"),
              ],
            },
            {
              type: "bulletList",
              content: [
                {
                  type: "listItem",
                  content: [{ type: "paragraph", content: [text("пункт")] }],
                },
              ],
            },
            {
              type: "table",
              content: [
                {
                  type: "tableRow",
                  content: [
                    {
                      type: "tableHeader",
                      content: [{ type: "paragraph", content: [text("Имя")] }],
                    },
                    {
                      type: "tableCell",
                      content: [{ type: "paragraph", content: [text("A|Б")] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  });
  assert.ok(rich.includes("[сайт](<https://example.com/a(b)>)"));
  assert.ok(rich.includes("&lt;script&gt; \\*буквально\\* a\\_b"));
  assert.match(rich, /\n- пункт\n/);
  assert.ok(rich.includes("| Имя | A\\|Б |\n| --- | --- |"));
  assert.ok(!exportPlainText(data).includes("**жирный**"));
});
test("compilation includes standalone chapters, parent text and scenes in manuscript order regardless of wordCount", () => {
  assert.deepEqual(
    data.chapters.map((c) => c.id),
    ["a", "a1", "a2", "b"],
  );
  assert.equal(
    manuscriptChapters(chapters, { scope: "chapter", chapterId: "a2" }).length,
    3,
  );
  assert.deepEqual(
    manuscriptChapters(chapters, { scope: "scene", chapterId: "a1" }).map(
      (c) => c.id,
    ),
    ["a1"],
  );
  assert.deepEqual(
    manuscriptChapters(chapters, {
      scope: "selection",
      chapterIds: ["b", "a"],
    }).map((c) => c.id),
    ["a", "a1", "a2", "b"],
  );
  assert.throws(
    () =>
      manuscriptChapters(chapters, { scope: "scene", chapterId: "foreign" }),
    /не найдена/,
  );
  assert.throws(
    () => manuscriptChapters(chapters, { scope: "selection", chapterIds: [] }),
    /Выберите/,
  );
});
test("plain text keeps adjacent formatting runs in one paragraph and includes notes", () => {
  const t = exportPlainText(data);
  assert.ok(t.includes("Начало жирный конец.[1]"));
  assert.ok(t.includes("[1] Пояснение & проверка."));
  assert.ok(t.includes("Глава без сцен. Финал."));
});
test("ordering and subtree selection hold over 200 shuffled hierarchies without mutation", () => {
  for (let k = 0; k < 200; k++) {
    const rows: SourceChapter[] = Array.from({ length: 5 }, (_, i) => ({
      ...chapters[0]!,
      id: "root" + i,
      orderIndex: i,
      parentId: null,
    }));
    rows.push(
      ...Array.from({ length: 20 }, (_, i) => ({
        ...chapters[1]!,
        id: "child" + i,
        orderIndex: i % 4,
        parentId: "root" + Math.floor(i / 4),
      })),
    );
    const before = JSON.stringify(rows);
    const got = manuscriptChapters(
      [...rows].sort((a, b) => a.id.localeCompare(b.id) * (k % 2 ? 1 : -1)),
    );
    assert.equal(new Set(got.map((c) => c.id)).size, 25);
    for (let i = 0; i < 5; i++) assert.equal(got[i * 5]!.id, "root" + i);
    assert.equal(JSON.stringify(rows), before);
  }
});
test("DOCX is a readable CRC-valid archive with native footnotes, bold and complete chapters", async () => {
  const b = await generateDocx(data);
  await assertExportArchive(b, "docx");
  const z = await JSZip.loadAsync(b, { checkCRC32: true }),
    doc = await z.file("word/document.xml")!.async("string");
  assert.ok(doc.includes("Глава без сцен. Финал."));
  assert.ok(doc.includes("<w:b"));
  assert.ok(doc.includes("w:footnoteReference"));
  assert.ok(
    (await z.file("word/footnotes.xml")!.async("string")).includes(
      "Пояснение &amp; проверка.",
    ),
  );
  assert.equal(b.readUInt32LE(0), 0x04034b50);
});
test("EPUB has stored first mimetype, complete spine, notes, metadata and valid compressed content", async () => {
  const b = await generateEpub(data);
  assert.equal(b.readUInt16LE(8), 0);
  assert.equal(b.subarray(30, 38).toString(), "mimetype");
  await assertExportArchive(b, "epub");
  const z = await JSZip.loadAsync(b, { checkCRC32: true });
  const opf = await z.file("OEBPS/content.opf")!.async("string");
  assert.ok(opf.includes("dcterms:modified"));
  assert.ok(
    (await z.file("OEBPS/chapter4.xhtml")!.async("string")).includes(
      "Глава без сцен. Финал.",
    ),
  );
  assert.ok(
    (await z.file("OEBPS/chapter2.xhtml")!.async("string")).includes(
      "<strong>жирный</strong>",
    ),
  );
  assert.ok(
    (await z.file("OEBPS/chapter2.xhtml")!.async("string")).includes(
      "Пояснение &amp; проверка.",
    ),
  );
});
test("PDF embeds a Unicode font and emits a complete multi-page binary", async () => {
  const b = await generatePdf({
    ...data,
    chapters: [
      ...data.chapters,
      ...Array.from({ length: 30 }, (_, i) => ({
        ...chapters[0]!,
        id: "p" + i,
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [text("Длинный текст ".repeat(100))],
            },
          ],
        },
      })),
    ],
  });
  await assertExportArchive(b, "pdf");
  const t = b.toString("latin1");
  assert.ok(t.includes("/ToUnicode"));
  assert.ok(t.includes("/FontFile2"));
  assert.ok(b.length > 10000);
});
test("FB2 keeps all chapters and links footnotes, escaping XML safely", async () => {
  const t = (await generateFb2(data)).toString();
  assert.ok(t.includes("Глава без сцен. Финал."));
  assert.ok(t.includes("<strong>жирный</strong>"));
  assert.ok(t.includes('<p id="note1">'));
  assert.ok(t.includes("Пояснение &amp; проверка."));
});
test("integrity detector rejects corrupt archives and PDFs but accepts healthy files", async () => {
  await assert.rejects(assertExportArchive(Buffer.from("PK invalid"), "docx"));
  await assert.rejects(
    assertExportArchive(Buffer.from("%PDF- fake"), "pdf"),
    /Ошибка проверки/,
  );
  await assertExportArchive(await generateEpub(data), "epub");
});

test("PDF images stay inside page margins and reserve their actual rendered height", async () => {
  const [{ default: PDFDocument }, { default: sharp }] = await Promise.all([
    import("pdfkit"),
    import("sharp"),
  ]);
  const original = PDFDocument.prototype.image,
    placements: Array<{ top: number; height: number; bottom: number }> = [];
  PDFDocument.prototype.image = function (
    this: PDFKit.PDFDocument,
    source: Buffer,
    x: number,
    y: number,
    options: PDFKit.Mixins.ImageOption,
  ) {
    const scale = options.height
      ? options.height / 450
      : Math.min(
          (options.fit?.[0] ?? 300) / 300,
          (options.fit?.[1] ?? 450) / 450,
        );
    placements.push({
      top: y,
      height: 450 * scale,
      bottom: this.page.height - this.page.margins.bottom,
    });
    return original.call(this, source, x, y, options);
  } as typeof original;
  try {
    const source =
      "data:image/png;base64," +
      (
        await sharp({
          create: {
            width: 300,
            height: 450,
            channels: 3,
            background: "#124567",
          },
        })
          .png()
          .toBuffer()
      ).toString("base64");
    await generatePdf({
      projectName: "Картинка",
      chapters: [
        {
          ...chapters[0]!,
          content: {
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [text("Вступительный текст ".repeat(15))],
              },
              { type: "image", attrs: { src: source } },
              { type: "paragraph", content: [text("После изображения")] },
            ],
          },
        },
      ],
    });
    assert.ok(placements.length > 0);
    for (const p of placements)
      assert.ok(p.top + p.height <= p.bottom + 1, JSON.stringify(p));
  } finally {
    PDFDocument.prototype.image = original;
  }
});

test("equal order indexes follow creation order used by the manuscript tree", () => {
  const rows = [
    {
      ...chapters[0]!,
      id: "a-newer",
      orderIndex: 0,
      createdAt: new Date("2026-02-01"),
    },
    {
      ...chapters[0]!,
      id: "z-older",
      orderIndex: 0,
      createdAt: new Date("2026-01-01"),
    },
  ];
  assert.deepEqual(
    manuscriptChapters(rows).map((c) => c.id),
    ["z-older", "a-newer"],
  );
});

test("DOCX scales tall illustrations to the printable page height without cropping", async () => {
  const { default: sharp } = await import("sharp");
  const src =
    "data:image/png;base64," +
    (
      await sharp({
        create: {
          width: 100,
          height: 2000,
          channels: 3,
          background: "#124567",
        },
      })
        .png()
        .toBuffer()
    ).toString("base64");
  const buf = await generateDocx({
    ...data,
    chapters: [
      {
        ...chapters[0]!,
        content: { type: "doc", content: [{ type: "image", attrs: { src } }] },
      },
    ],
  });
  const z = await JSZip.loadAsync(buf);
  const xml = await z.file("word/document.xml")!.async("string");
  const height = Number(xml.match(/<wp:extent[^>]*cy="(\d+)"/)?.[1]);
  assert.ok(height > 0 && height <= 820 * 9525, String(height));
  await assertExportArchive(buf, "docx");
  z.file("word/document.xml", xml.replace(/cy="\d+"/, 'cy="99999999"'));
  await assert.rejects(
    assertExportArchive(await z.generateAsync({ type: "nodebuffer" }), "docx"),
    /не помещается/,
  );
});
