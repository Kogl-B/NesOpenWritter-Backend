import sharp from "sharp";
const photo =
  "data:image/png;base64," +
  (
    await sharp({
      create: { width: 60, height: 40, channels: 3, background: "#b42828" },
    })
      .png()
      .toBuffer()
  ).toString("base64");
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildExportPlan,
  exportPlainText,
  generateEpub,
  generateDocx,
} from "./bookExport.js";
import JSZip from "jszip";
const t = (text: string) => ({ type: "text", text });
export const data = {
  projectName: "Book",
  chapters: [
    {
      id: "one",
      title: "Chapter one",
      kind: "chapter",
      wordCount: 1,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              t("BEFORE "),
              {
                type: "directoryReference",
                attrs: {
                  id: "ref1",
                  label: "Lift",
                  exportCard: {
                    table: "Anomalies",
                    title: "Lift",
                    fields: [
                      {
                        id: "desc",
                        label: "Description",
                        kind: "text",
                        value: "WORLD_EXTRACT_ONE",
                      },
                      {
                        id: "photo",
                        label: "Фото",
                        kind: "photo",
                        value: photo,
                      },
                    ],
                  },
                },
              },
              {
                type: "footnoteReference",
                attrs: { id: "n1", text: "FOOTNOTE_ONE" },
              },
            ],
          },
        ],
      },
    },
    {
      id: "two",
      title: "Chapter two",
      kind: "chapter",
      wordCount: 1,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              t("SECOND_UNIT"),
              {
                type: "footnoteReference",
                attrs: { id: "n2", text: "FOOTNOTE_TWO" },
              },
            ],
          },
        ],
      },
    },
  ],
};
test("world extract and its photo are exported at the end of their own unit", () => {
  const p = buildExportPlan(data);
  const s = JSON.stringify(p.chapters[0]);
  assert.ok(s.includes("WORLD_EXTRACT_ONE"));
  assert.ok(s.includes("data:image/png"));
  assert.ok(!JSON.stringify(p.chapters[1]).includes("WORLD_EXTRACT_ONE"));
});
test("TXT notes belong before the next unit, not at the end of the book", () => {
  const txt = exportPlainText(data);
  assert.ok(txt.indexOf("FOOTNOTE_ONE") < txt.indexOf("Chapter two"));
});
test("EPUB notes are in the same chapter as their references", async () => {
  const z = await JSZip.loadAsync(await generateEpub(data));
  const c = await z.file("OEBPS/chapter1.xhtml")!.async("string");
  assert.ok(c.includes("FOOTNOTE_ONE"));
  assert.ok(c.includes("WORLD_EXTRACT_ONE"));
  assert.ok(!c.includes("FOOTNOTE_TWO"));
});
test("DOCX has section-end footnotes for each exported unit", async () => {
  const z = await JSZip.loadAsync(await generateDocx(data));
  assert.match(
    await z.file("word/document.xml")!.async("string"),
    /w:pos w:val="sectEnd"/,
  );
});

import {
  generatePdf,
  generateFb2,
  exportPortableMarkdown,
} from "./bookExport.js";
import { parseManuscript, importText } from "./manuscriptImport.js";
for (const [ext, make] of Object.entries({
  docx: generateDocx,
  epub: generateEpub,
  fb2: generateFb2,
  md: exportPortableMarkdown,
  pdf: generatePdf,
}))
  test("attachments roundtrip " + ext, async () => {
    const out = await make(data);
    const plan = await parseManuscript(
      Buffer.isBuffer(out) ? out : Buffer.from(out),
      "Book." + ext,
    );
    assert.ok(JSON.stringify(plan).includes('"type":"image"'), ext);
    assert.ok(
      plan.units
        .map((u) => importText(u.content))
        .join("\n")
        .includes("WORLD_EXTRACT_ONE"),
      ext,
    );
  });
test("JSON export snapshots import without foreign live reference dependencies", async () => {
  const plan = await parseManuscript(
    Buffer.from(
      JSON.stringify({ project: { name: "Book" }, chapters: data.chapters }),
    ),
    "Book.json",
  );
  assert.ok(JSON.stringify(plan).includes("WORLD_EXTRACT_ONE"));
  assert.ok(!JSON.stringify(plan).includes('"type":"directoryReference"'));
  assert.ok(JSON.stringify(plan).includes('"type":"image"'));
});
test("unresolved directory reference is rejected instead of silently dropped", () => {
  assert.throws(
    () =>
      buildExportPlan({
        projectName: "Book",
        chapters: [
          {
            ...data.chapters[0]!,
            content: {
              type: "doc",
              content: [
                { type: "directoryReference", attrs: { id: "missing" } },
              ],
            },
          },
        ],
      }),
    { code: "EXPORT_DIRECTORY_UNRESOLVED" },
  );
});

import { portableExportChapters } from "./bookExport.js";
test("portable JSON stores the selected extract and its image bytes", async () => {
  const chapters = await portableExportChapters(data);
  const s = JSON.stringify(chapters);
  assert.ok(s.includes("WORLD_EXTRACT_ONE"));
  assert.ok(s.includes("data:image/png;base64,"));
  assert.ok(!s.includes('"type":"directoryReference"'));
  const plan = await parseManuscript(
    Buffer.from(JSON.stringify({ project: { name: "Book" }, chapters })),
    "Book.json",
  );
  assert.ok(JSON.stringify(plan).includes('"type":"image"'));
});

import { assertExportArchive } from "./bookExport.js";
test("FB2 structural detector rejects mixed prose and nested sections", async () => {
  const good = await generateFb2(data);
  await assertExportArchive(good, "fb2");
  const bad = Buffer.from(
    good
      .toString()
      .replace(
        "<section>",
        "<section><p>Invalid mixed prose</p><section><p>Child</p></section>",
      ),
  );
  await assert.rejects(assertExportArchive(bad, "fb2"), {
    code: "EXPORT_INTEGRITY_FAILED",
    statusCode: 500,
    incidentCode: "EXPORT_INTEGRITY_FAILED",
  });
});
test("legacy author tips and linked photos are included as native notes and end materials", () => {
  const p = buildExportPlan({
    projectName: "Legacy",
    chapters: [
      {
        ...data.chapters[0]!,
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "word",
                  marks: [
                    {
                      type: "authorTip",
                      attrs: { text: "LEGACY_AUTHOR_NOTE" },
                    },
                  ],
                },
                {
                  type: "text",
                  text: "Фото",
                  marks: [{ type: "link", attrs: { href: photo } }],
                },
              ],
            },
          ],
        },
      },
    ],
  });
  assert.ok(JSON.stringify(p).includes("LEGACY_AUTHOR_NOTE"));
  assert.ok(p.chapters[0]!.blocks.some((b) => b.kind === "image"));
});
test("JSON legacy notes survive while executable/system marks are removed", async () => {
  const doc = {
    project: { name: "Legacy" },
    chapters: [
      {
        id: "one",
        title: "Глава 1",
        kind: "chapter",
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "word",
                  marks: [
                    { type: "authorTip", attrs: { text: "JSON_LEGACY_NOTE" } },
                    { type: "declaration", attrs: { formula: "@hero+100" } },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  };
  const plan = await parseManuscript(
    Buffer.from(JSON.stringify(doc)),
    "Legacy.json",
  );
  const s = JSON.stringify(plan);
  assert.ok(s.includes("JSON_LEGACY_NOTE"));
  assert.ok(s.includes("footnoteReference"));
  assert.ok(!s.includes('"type":"declaration"'));
  const nodeDoc=structuredClone(doc);(nodeDoc.chapters[0]!.content.content[0]!.content as any[]).push({type:"authorTip",attrs:{text:"LEGACY_NODE_NOTE"}});const nodePlan=await parseManuscript(Buffer.from(JSON.stringify(nodeDoc)),"Legacy.json");assert.ok(JSON.stringify(nodePlan).includes("LEGACY_NODE_NOTE"));assert.ok(!JSON.stringify(nodePlan).includes('"type":"authorTip"'));
});
