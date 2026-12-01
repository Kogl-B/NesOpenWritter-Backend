import test from "node:test";
import assert from "node:assert/strict";
import {
  generateFb2,
  exportMarkdown,
  assertExportArchive,
  generatePdf,
} from "./bookExport.js";
import PDFDocument from "pdfkit";
const text = (text: string, marks?: any[]) => ({ type: "text", text, marks });
const doc = (content: any[]) => ({
  projectName: "Тест",
  chapters: [
    {
      id: "one",
      title: "Глава",
      kind: "chapter",
      wordCount: 0,
      content: { type: "doc", content },
    },
  ],
});
test("adjacent equal styles do not leak Markdown delimiters", () => {
  const out = exportMarkdown(
    doc([
      {
        type: "paragraph",
        content: [text("А", [{ type: "bold" }]), text("Б", [{ type: "bold" }])],
      },
    ]),
  );
  assert.ok(out.includes("**АБ**"));
  assert.ok(!out.includes("****"));
});
test("literal numbered paragraphs stay paragraphs, real lists stay lists", () => {
  const out = exportMarkdown(
    doc([
      { type: "paragraph", content: [text("1. Обычный текст")] },
      {
        type: "orderedList",
        content: [
          {
            type: "listItem",
            content: [{ type: "paragraph", content: [text("Первый")] }],
          },
        ],
      },
    ]),
  );
  assert.ok(out.includes("1\\. Обычный текст"));
  assert.ok(out.includes("\n1. Первый"));
});
test("Markdown retains inline PNG images", () => {
  const src = "data:image/png;base64,AAAA";
  const out = exportMarkdown(
    doc([{ type: "image", attrs: { src, alt: "Картинка" } }]),
  );
  assert.ok(out.includes("![Картинка](<" + src + ">)"));
});
test("FB2 uses a schema-supported general prose genre", async () => {
  const out = await generateFb2(
    doc([{ type: "paragraph", content: [text("Текст")] }]),
  );
  assert.ok(out.toString().includes("<genre>unrecognised</genre>"));
});
test("FB2 detector accepts valid output and rejects invalid genres and broken XML", async () => {
  const out = await generateFb2(
    doc([{ type: "paragraph", content: [text("Текст")] }]),
  );
  await assertExportArchive(out, "fb2");
  for (const bad of [
    out.toString().replace("unrecognised", "prose"),
    out.toString().replace("</body>", ""),
  ])
    await assert.rejects(assertExportArchive(Buffer.from(bad), "fb2"), {
      code: "EXPORT_INTEGRITY_FAILED",
    });
});
test("PDF keeps emphasis for aligned paragraphs", async () => {
  const original = PDFDocument.prototype.text;
  let font = "";
  PDFDocument.prototype.text = function (value: any, ...rest: any[]) {
    if (value === "ЦЕНТР ЖИРНЫЙ") font = (this as any)._font.name;
    return (original as any).call(this, value, ...rest);
  };
  try {
    await generatePdf(
      doc([
        {
          type: "paragraph",
          attrs: { textAlign: "center" },
          content: [text("ЦЕНТР ЖИРНЫЙ", [{ type: "bold" }])],
        },
      ]),
    );
    assert.match(font, /Bold/i);
  } finally {
    PDFDocument.prototype.text = original;
  }
});

test("EPUB exposes semantic endnotes for independent conversion readers", async () => {
  const { generateEpub } = await import("./bookExport.js");
  const { default: JSZip } = await import("jszip");
  const out = await generateEpub(
    doc([
      {
        type: "paragraph",
        content: [
          text("Текст"),
          { type: "footnoteReference", attrs: { text: "Примечание" } },
        ],
      },
    ]),
  );
  const zip = await JSZip.loadAsync(out);
  assert.ok(
    (await zip.file("OEBPS/chapter1.xhtml")!.async("string")).includes(
      'class="footnote-ref" role="doc-noteref"',
    ),
  );
  const notes = await zip.file("OEBPS/chapter1.xhtml")!.async("string");
  assert.ok(notes.includes('class="footnotes" epub:type="footnotes"'));
  assert.ok(notes.includes('role="doc-footnote"'));
});

test("single-chapter export shows its title once in text, Word and PDF", async () => {
  const { exportPlainText, generateDocx } = await import("./bookExport.js");
  const { default: JSZip } = await import("jszip");
  const d = doc([{ type: "paragraph", content: [text("Текст")] }]);
  d.projectName = "Глава";
  for (const out of [exportPlainText(d), exportMarkdown(d)])
    assert.equal(out.match(/Глава/g)?.length, 1);
  const zip = await JSZip.loadAsync(await generateDocx(d));
  assert.equal(
    (await zip.file("word/document.xml")!.async("string")).match(/Глава/g)
      ?.length,
    1,
  );
  const original = PDFDocument.prototype.text;
  let titles = 0;
  PDFDocument.prototype.text = function (value: any, ...rest: any[]) {
    if (value === "Глава") titles++;
    return (original as any).call(this, value, ...rest);
  };
  try {
    await generatePdf(d);
    assert.equal(titles, 1);
  } finally {
    PDFDocument.prototype.text = original;
  }
});
test("PDF table emphasis survives rendering", async () => {
  const original = PDFDocument.prototype.text;
  let font = "";
  PDFDocument.prototype.text = function (value: any, ...rest: any[]) {
    if (value === "ЯЧЕЙКА А") font = (this as any)._font.name;
    return (original as any).call(this, value, ...rest);
  };
  try {
    await generatePdf(
      doc([
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [text("ЯЧЕЙКА А", [{ type: "bold" }])],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]),
    );
    assert.match(font, /Bold/i);
  } finally {
    PDFDocument.prototype.text = original;
  }
});
