import test from "node:test";
import assert from "node:assert/strict";
import {
  generateDocx,
  generateEpub,
  generateFb2,
  generatePdf,
  exportPortableMarkdown,
} from "./bookExport.js";
import { parseManuscript } from "./manuscriptImport.js";
const data = {
  projectName: "Книга",
  chapters: [
    {
      id: "one",
      title: "Глава 1",
      kind: "chapter",
      wordCount: 0,
      content: { type: "doc", content: [] },
    },
    {
      id: "scene",
      title: "Сцена 1",
      kind: "scene",
      wordCount: 1,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "Текст сцены" }],
          },
        ],
      },
    },
    {
      id: "two",
      title: "Глава 2",
      kind: "chapter",
      wordCount: 1,
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Финал" }] },
        ],
      },
    },
  ],
};
for (const [ext, make] of Object.entries({
  docx: generateDocx,
  epub: generateEpub,
  fb2: generateFb2,
  pdf: generatePdf,
  md: exportPortableMarkdown,
}))
  test("empty chapter and scene hierarchy " + ext, async () => {
    const out = await make(data);
    const plan = await parseManuscript(
      Buffer.isBuffer(out) ? out : Buffer.from(out),
      "Book." + ext,
    );
    assert.deepEqual(
      plan.units.map((u) => [u.kind, u.title]),
      [
        ["chapter", "Глава 1"],
        ["scene", "Сцена 1"],
        ["chapter", "Глава 2"],
      ],
    );
  });
