import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import JSZip from "jszip";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  ImageRun,
  FootnoteReferenceRun,
  FootnotePosition,
  SectionType,
  ExternalHyperlink,
  Table,
  TableRow,
  TableCell,
  HeadingLevel,
  AlignmentType,
  type ParagraphChild,
} from "docx";
import { portraitStorageUrl } from "./portraitThumb.js";

export type SourceChapter = {
  id: string;
  title: string;
  kind: string;
  content: unknown;
  wordCount: number;
  parentId?: string | null;
  orderIndex?: number;
  createdAt?: Date | string;
};
export type ExportSelection = {
  scope?: "book" | "chapter" | "scene" | "selection";
  chapterId?: string;
  chapterIds?: string[];
};
export type ExportData = {
  projectName: string;
  author?: string;
  cover?: string | null;
  chapters: SourceChapter[];
  characters?: unknown[];
  locations?: unknown[];
};
type Mark = { type?: string; attrs?: Record<string, unknown> };
type Node = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Mark[];
  content?: Node[];
};
type Run = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  link?: string;
  note?: number;
};
type Block = {
  kind: "paragraph" | "heading" | "image" | "table";
  runs: Run[];
  level?: number;
  align?: "left" | "right" | "center" | "justify";
  src?: string;
  list?: boolean;
  rows?: Block[][][];
};
type Asset = {
  id: string;
  data: Buffer;
  type: "png";
  width: number;
  height: number;
};
type Plan = {
  title: string;
  author: string;
  chapters: {
    id: string;
    title: string;
    kind: string;
    blocks: Block[];
    notes: { id: number; text: string }[];
  }[];
  notes: { id: number; text: string }[];
  assets: Map<string, Asset>;
  cover?: Asset;
};
const fail = (code: string, message: string, statusCode = 422) =>
  Object.assign(new Error(message), { code, statusCode, ...(statusCode >= 500 ? {incidentCode:code} : {}) });
const clean = (s: unknown) =>
  String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
const esc = (s: unknown) =>
  clean(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const safeLink = (s: unknown) => {
  try {
    const u = new URL(String(s));
    return ["https:", "http:", "mailto:"].includes(u.protocol)
      ? u.href
      : undefined;
  } catch {
    return undefined;
  }
};
export function manuscriptChapters(
  chapters: SourceChapter[],
  selection: ExportSelection = {},
): SourceChapter[] {
  const sorted = [...chapters].sort(
    (a, b) =>
      (a.orderIndex ?? 0) - (b.orderIndex ?? 0) ||
      new Date(a.createdAt ?? 0).getTime() -
        new Date(b.createdAt ?? 0).getTime(),
  );
  const byId = new Map(sorted.map((c) => [c.id, c]));
  const descendants = (id: string) => {
    const out: SourceChapter[] = [];
    const used = new Set<string>();
    const visit = (key: string) => {
      if (used.has(key))
        throw fail(
          "EXPORT_STRUCTURE_INVALID",
          "Обнаружен цикл глав. Проверьте структуру рукописи.",
        );
      used.add(key);
      const n = byId.get(key);
      if (n) out.push(n);
      for (const c of sorted.filter((c) => c.parentId === key)) visit(c.id);
    };
    visit(id);
    return out;
  };
  const scope = selection.scope ?? "book";
  if (scope === "scene" || scope === "chapter") {
    let node = byId.get(selection.chapterId ?? "");
    if (!node)
      throw fail(
        "EXPORT_CHAPTER_NOT_FOUND",
        "Глава или сцена не найдена в этой книге.",
        404,
      );
    if (scope === "scene") return [node];
    const seen = new Set<string>();
    while (node.parentId) {
      if (seen.has(node.id))
        throw fail("EXPORT_STRUCTURE_INVALID", "Обнаружен цикл глав.");
      seen.add(node.id);
      const parent = byId.get(node.parentId);
      if (!parent) break;
      node = parent;
    }
    return descendants(node.id);
  }
  const roots = sorted.filter((c) => !c.parentId || !byId.has(c.parentId));
  if (scope === "selection") {
    const ids = new Set(selection.chapterIds ?? []);
    if (!ids.size)
      throw fail("EXPORT_EMPTY_SELECTION", "Выберите хотя бы одну главу.");
    if ([...ids].some((id) => !roots.some((c) => c.id === id)))
      throw fail(
        "EXPORT_CHAPTER_NOT_FOUND",
        "Выбранная глава не принадлежит этой книге.",
        404,
      );
    return roots.filter((c) => ids.has(c.id)).flatMap((c) => descendants(c.id));
  }
  const ordered = roots.flatMap((c) => descendants(c.id));
  if (ordered.length !== chapters.length)
    throw fail(
      "EXPORT_STRUCTURE_INVALID",
      "Не удалось собрать все главы. Проверьте их родительские связи.",
    );
  return ordered;
}
function inline(node: Node, notes: Plan["notes"]): Run[] {
  if (node.type === "footnoteReference" || node.type === "authorTip") {
    const id = notes.length + 1;
    notes.push({ id, text: clean(node.attrs?.text) });
    return [{ text: `[${id}]`, note: id }];
  }
  if (node.type === "hardBreak") return [{ text: "\n" }];
  if (typeof node.text === "string") {
    const marks = node.marks ?? [],
      style = marks.find((m) => m.type === "textStyle")?.attrs;
    const r: Run = {
      text: clean(node.text),
      bold: marks.some((m) => m.type === "bold"),
      italic: marks.some((m) => m.type === "italic"),
      underline: marks.some((m) => m.type === "underline"),
      strike: marks.some((m) => m.type === "strike"),
      link: safeLink(marks.find((m) => m.type === "link")?.attrs?.href),
    };
    if (/^#[a-f\d]{6}$/i.test(String(style?.color)))
      r.color = String(style!.color);
    const out = [r];
    for (const m of marks.filter(
      (m) => m.type === "footnote" || m.type === "authorTip",
    )) {
      const id = notes.length + 1;
      notes.push({ id, text: clean(m.attrs?.text) });
      out.push({ text: `[${id}]`, note: id });
    }
    return out;
  }
  const children = (node.content ?? []).flatMap((n) => inline(n, notes));
  if (children.length) return children;
  const label = node.attrs?.label ?? node.attrs?.title ?? node.attrs?.name;
  return label ? [{ text: clean(label) }] : [];
}
function blocks(value: unknown, notes: Plan["notes"], prefix = ""): Block[] {
  if (typeof value === "string")
    return value
      .split(/\r?\n/)
      .map((text) => ({ kind: "paragraph", runs: [{ text: clean(text) }] }));
  if (!value || typeof value !== "object") return [];
  const n = value as Node,
    c = n.content ?? [];
  if (n.type === "image" || n.type === "resizableImage")
    return [
      {
        kind: "image",
        runs: [{ text: clean(n.attrs?.alt) }],
        src: String(n.attrs?.src ?? ""),
      },
    ];
  if (n.type === "table")
    return [
      {
        kind: "table",
        runs: [],
        rows: c.map((row) =>
          (row.content ?? []).map((cell) =>
            (cell.content ?? []).flatMap((n) => blocks(n, notes)),
          ),
        ),
      },
    ];
  if (n.type === "bulletList" || n.type === "orderedList")
    return c.flatMap((item, i) => {
      const parts = (item.content ?? []).flatMap((n) => blocks(n, notes));
      if (parts[0]) parts[0].list = true;
      if (parts[0])
        parts[0].runs.unshift({
          text:
            n.type === "orderedList"
              ? `${Number(n.attrs?.start ?? 1) + i}. `
              : "• ",
        });
      return parts;
    });
  if (
    n.type === "paragraph" ||
    n.type === "heading" ||
    n.type === "codeBlock"
  ) {
    const align = String(n.attrs?.textAlign ?? "left");
    return [
      {
        kind: n.type === "heading" ? "heading" : "paragraph",
        level: Math.max(1, Math.min(6, Number(n.attrs?.level) || 1)),
        align: ["left", "right", "center", "justify"].includes(align)
          ? (align as Block["align"])
          : "left",
        runs: [
          ...(prefix ? [{ text: prefix }] : []),
          ...c.flatMap((n) => inline(n, notes)),
        ],
      },
    ];
  }
  if (n.type === "horizontalRule")
    return [{ kind: "paragraph", runs: [{ text: "— — —" }] }];
  if (c.length) return c.flatMap((n) => blocks(n, notes));
  const r = inline(n, notes);
  return r.length ? [{ kind: "paragraph", runs: r }] : [];
}
/** A portable, selected snapshot. It never keeps a dependency on another project's live row. */
export function materializeExportAttachments(value: unknown): unknown {
  const cards = new Map<string, Record<string, any>>();
  const linkedPhotos = new Map<string, string>();
  const visit = (n: any): any => {
    if (!n || typeof n !== "object") return n;
    if (n.type === "text" && String(n.text).trim() === "Фото") {
      const href = Array.isArray(n.marks)
        ? n.marks.find((m: any) => m.type === "link")?.attrs?.href
        : undefined;
      if (
        typeof href === "string" &&
        (/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(href) ||
          portraitStorageUrl(href, process.env.R2_PUBLIC_BASE_URL))
      )
        linkedPhotos.set(href, "Фото");
    }
    if (n.type === "directoryReference") {
      const card = n.attrs?.exportCard;
      if (
        !card ||
        typeof card.title !== "string" ||
        !Array.isArray(card.fields)
      )
        throw fail(
          "EXPORT_DIRECTORY_UNRESOLVED",
          "Справочная вставка не подготовлена к экспорту.",
        );
      const key = String(n.attrs?.id ?? cards.size);
      cards.set(key, card);
      return { type: "text", text: `[Справка: ${clean(card.title)}]` };
    }
    return {
      ...n,
      ...(Array.isArray(n.content) ? { content: n.content.map(visit) } : {}),
    };
  };
  const result = visit(value);
  if (!cards.size && !linkedPhotos.size) return result;
  const para = (text: string, bold = false) => ({
    type: "paragraph",
    content: [
      { type: "text", text, ...(bold ? { marks: [{ type: "bold" }] } : {}) },
    ],
  });
  const appendix: any[] = [para("Справочные материалы", true)];
  for (const card of cards.values()) {
    appendix.push(para(`${clean(card.title)} · ${clean(card.table)}`, true));
    for (const field of card.fields) {
      if (typeof field.value !== "string" || !field.value) continue;
      if (field.kind === "photo")
        appendix.push(para(clean(field.label) || "Фото", true), {
          type: "image",
          attrs: {
            src: field.value,
            alt: clean(card.title) + " · " + clean(field.label),
          },
        });
      else appendix.push(para(`${clean(field.label)}: ${clean(field.value)}`));
    }
  }
  const attached = new Set(
    [...cards.values()].flatMap((card) =>
      card.fields
        .filter((f: any) => f.kind === "photo")
        .map((f: any) => f.value),
    ),
  );
  for (const [src, alt] of linkedPhotos)
    if (!attached.has(src))
      appendix.push(para(alt, true), { type: "image", attrs: { src, alt } });
  return {
    type: "doc",
    content: [
      ...(Array.isArray(result?.content) ? result.content : []),
      ...appendix,
    ],
  };
}
export function buildExportPlan(data: ExportData): Plan {
  const notes: Plan["notes"] = [];
  return {
    title: clean(data.projectName),
    author: clean(data.author || "Автор"),
    chapters: data.chapters.map((c) => {
      const start = notes.length;
      const body = blocks(materializeExportAttachments(c.content), notes);
      return {
        id: c.id,
        title: clean(c.title),
        kind: c.kind,
        blocks: body,
        notes: notes.slice(start),
      };
    }),
    notes,
    assets: new Map(),
  };
}
export function exportPlainText(data: ExportData): string {
  const p = buildExportPlan(data);
  const text = (b: Block): string =>
    b.kind === "table"
      ? (b.rows ?? [])
          .map((r) => r.map((c) => c.map(text).join("\n")).join("\t"))
          .join("\n")
      : b.kind === "image"
        ? `[Фото: ${b.runs.map((r) => r.text).join("")}] ${b.src ?? ""}`
        : b.runs.map((r) => r.text).join("");
  return [
    p.title,
    ...p.chapters.flatMap((c, i) => [
      ...(i === 0 && c.title === p.title ? [] : [c.title]),
      ...c.blocks.map(text),
      ...(c.notes.length
        ? ["Примечания", ...c.notes.map((n) => `[${n.id}] ${n.text}`)]
        : []),
    ]),
  ].join("\n\n");
}
/** UTF-8 Markdown: document structure, inline styles and endnotes. */
export function exportMarkdown(data: ExportData, prepared?: Plan): string {
  const p = prepared ?? buildExportPlan(data);
  const escape = (text: string) =>
    text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/([\\`*_{}\[\]#!|~])/g, "\\$1");
  const runs = (items: Run[]): string => {
    const merged: Run[] = [];
    for (const item of items) {
      const previous = merged.at(-1);
      const style = (r: Run) =>
        JSON.stringify([
          !!r.bold,
          !!r.italic,
          !!r.strike,
          !!r.underline,
          r.link,
        ]);
      if (
        previous &&
        !previous.note &&
        !item.note &&
        style(previous) === style(item)
      )
        previous.text += item.text;
      else merged.push({ ...item });
    }
    return merged
      .map((r) => {
        if (r.note) return `[^${r.note}]`;
        let value = escape(r.text);
        const wrap = (mark: string) => {
          value = value.replace(/^(\s*)([\s\S]*?)(\s*)$/, (_, a, b, c) =>
            b ? a + mark + b + mark + c : value,
          );
        };
        if (r.bold) wrap("**");
        if (r.italic) wrap("*");
        if (r.strike) wrap("~~");
        if (r.underline) value = `<u>${value}</u>`;
        if (r.link)
          value = `[${value}](<${r.link.replace(/</g, "%3C").replace(/>/g, "%3E")}>)`;
        return value;
      })
      .join("");
  };
  const block = (b: Block): string => {
    if (b.kind === "image") {
      const source =
        /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z\d+/=\r\n]+$/i.test(
          b.src ?? "",
        )
          ? b.src!.replace(/\r?\n/g, "")
          : safeLink(b.src);
      return source
        ? `![${escape(b.runs.map((r) => r.text).join(""))}](<${source.replace(/</g, "%3C").replace(/>/g, "%3E")}>)`
        : escape(b.runs.map((r) => r.text).join(""));
    }
    if (b.kind === "table") {
      const rows = b.rows ?? [];
      const width = Math.max(0, ...rows.map((r) => r.length));
      if (!width) return "";
      const row = (cells: Block[][]) =>
        `| ${Array.from({ length: width }, (_, i) => (cells[i] ?? []).map(block).join("<br>").replace(/\r?\n/g, "<br>")).join(" | ")} |`;
      return [
        row(rows[0]!),
        row(
          Array.from({ length: width }, () => [
            { kind: "paragraph", runs: [{ text: "---" }] },
          ]),
        ),
        ...rows.slice(1).map(row),
      ].join("\n");
    }
    let value = runs(b.runs).replace(/^• /, "- ").replace(/\n/g, "  \n");
    if (!b.list)
      value = value
        .replace(/^(\d+)([.)])(?=\s)/, "$1\\$2")
        .replace(/^-(?=\s)/, "\\-");
    if (b.kind === "heading")
      value = "#".repeat(Math.min(6, (b.level ?? 1) + 2)) + " " + value;
    return value;
  };
  return (
    [
      `# ${escape(p.title)}`,
      ...p.chapters.flatMap((c, i) => [
        ...(i === 0 && c.title === p.title
          ? []
          : [`${c.kind === "scene" ? "###" : "##"} ${escape(c.title)}`]),
        ...c.blocks.map(block),
        ...c.notes.map(
          (n) => `[^${n.id}]: ${escape(n.text).replace(/\r?\n/g, "\n    ")}`,
        ),
      ]),
    ].join("\n\n") + "\n"
  );
}
async function readImage(source: string): Promise<Buffer> {
  const data =
    /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z\d+/=\r\n]+)$/i.exec(
      source,
    );
  let body: Buffer;
  if (data) {
    if (data[1]!.length > 28_000_000)
      throw fail(
        "EXPORT_IMAGE_TOO_LARGE",
        "Изображение слишком велико для экспорта.",
      );
    body = Buffer.from(data[1]!, "base64");
  } else {
    const url = portraitStorageUrl(source, process.env.R2_PUBLIC_BASE_URL);
    if (!url)
      throw fail(
        "EXPORT_IMAGE_UNAVAILABLE",
        "Для экспорта загрузите внешнее изображение в «Мои фото» и вставьте сохранённое изображение.",
      );
    const r = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok || !r.body)
      throw fail(
        "EXPORT_IMAGE_UNAVAILABLE",
        "Не удалось получить изображение из хранилища. Повторите экспорт.",
      );
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of r.body) {
      size += chunk.length;
      if (size > 20 * 1024 * 1024)
        throw fail("EXPORT_IMAGE_TOO_LARGE", "Изображение превышает20МБ.");
      chunks.push(Buffer.from(chunk));
    }
    body = Buffer.concat(chunks);
  }
  return body;
}
async function prepare(data: ExportData): Promise<Plan> {
  const plan = buildExportPlan(data);
  const sources = new Set<string>();
  const visit = (b: Block) => {
    if (b.src) sources.add(b.src);
    b.rows?.forEach((r) => r.forEach((c) => c.forEach(visit)));
  };
  plan.chapters.forEach((c) => c.blocks.forEach(visit));
  if (data.cover) sources.add(data.cover);
  let total = 0;
  for (const src of sources) {
    const original = await readImage(src);
    total += original.length;
    if (total > 64 * 1024 * 1024)
      throw fail("EXPORT_IMAGES_LIMIT", "Изображения книги превышают64МБ.");
    const { data: bytes, info } = await sharp(original, {
      limitInputPixels: 40_000_000,
    })
      .rotate()
      .resize({
        width: 1600,
        height: 2000,
        fit: "inside",
        withoutEnlargement: true,
      })
      .png()
      .toBuffer({ resolveWithObject: true });
    const asset: Asset = {
      id: `image${plan.assets.size + 1}`,
      data: bytes,
      type: "png",
      width: info.width,
      height: info.height,
    };
    plan.assets.set(src, asset);
  }
  if (data.cover) plan.cover = plan.assets.get(data.cover);
  return plan;
}
// Deliberately keep assets inside the archive; never leave generator URLs in a book.
const textOf = (b: Block) => b.runs.map((r) => r.text).join("");
const htmlRun = (r: Run) => {
  let s = esc(r.text);
  if (r.bold) s = `<strong>${s}</strong>`;
  if (r.italic) s = `<em>${s}</em>`;
  if (r.underline) s = `<u>${s}</u>`;
  if (r.strike) s = `<s>${s}</s>`;
  if (r.link) s = `<a href="${esc(r.link)}">${s}</a>`;
  if (r.note)
    s = `<a class="footnote-ref" role="doc-noteref" epub:type="noteref" href="#note${r.note}"><sup>${s}</sup></a>`;
  return s;
};
function htmlBlock(b: Block, p: Plan): string {
  if (b.kind === "image") {
    const a = p.assets.get(b.src ?? "");
    return a
      ? `<figure><img src="${a.id}.png" alt="${esc(textOf(b))}"/></figure>`
      : "";
  }
  if (b.kind === "table")
    return `<table>${b.rows?.map((r) => `<tr>${r.map((c) => `<td>${c.map((v) => htmlBlock(v, p)).join("")}</td>`).join("")}</tr>`).join("")}</table>`;
  const tag = b.kind === "heading" ? `h${b.level}` : "p";
  return `<${tag} style="text-align:${b.align ?? "left"}">${b.runs.map(htmlRun).join("").replace(/\n/g, "<br/>") || "&#160;"}</${tag}>`;
}
const xhtml = (title: string, body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="ru"><head><title>${esc(title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body>${body}</body></html>`;
/** Standalone Markdown embeds owned images rather than relying on a temporary/live URL. */
export async function portableExportChapters(
  data: ExportData,
): Promise<SourceChapter[]> {
  const plan = await prepare(data);
  const copy = (n: any): any => {
    if (!n || typeof n !== "object") return n;
    if (n.type === "image") {
      const asset = plan.assets.get(n.attrs?.src ?? "");
      if (!asset)
        throw fail(
          "EXPORT_IMAGE_UNAVAILABLE",
          "Не удалось вложить изображение в JSON.",
        );
      return {
        ...n,
        attrs: {
          ...n.attrs,
          src: "data:image/png;base64," + asset.data.toString("base64"),
        },
      };
    }
    return {
      ...n,
      ...(Array.isArray(n.content) ? { content: n.content.map(copy) } : {}),
    };
  };
  return data.chapters.map((c) => ({
    ...c,
    content: copy(materializeExportAttachments(c.content)),
  }));
}
export async function exportPortableMarkdown(
  data: ExportData,
): Promise<string> {
  const plan = await prepare(data);
  const visit = (bs: Block[]) => {
    for (const b of bs) {
      if (b.kind === "image") {
        const asset = plan.assets.get(b.src ?? "");
        if (asset)
          b.src = "data:image/png;base64," + asset.data.toString("base64");
      }
      for (const row of b.rows ?? []) for (const cell of row) visit(cell);
    }
  };
  plan.chapters.forEach((c) => visit(c.blocks));
  return exportMarkdown(data, plan);
}
export async function generateEpub(data: ExportData): Promise<Buffer> {
  const p = await prepare(data),
    zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  );
  const chapters = p.chapters.map((c, i) => ({
    name: `chapter${i + 1}.xhtml`,
    title: c.title,
    id: `c${i + 1}`,
    body: `<${c.kind === "scene" ? "h2" : "h1"}>${esc(c.title)}</${c.kind === "scene" ? "h2" : "h1"}>${c.blocks.map((b) => htmlBlock(b, p)).join("")}${c.notes.length ? `<section class="footnotes" epub:type="footnotes"><p>Примечания</p>${c.notes.map((n) => `<aside epub:type="footnote" role="doc-footnote" id="note${n.id}"><p>[${n.id}] ${esc(n.text)}</p></aside>`).join("")}</section>` : ""}`,
  }));
  if (p.cover)
    chapters.unshift({
      name: "cover.xhtml",
      id: "coverpage",
      title: "Обложка",
      body: `<img src="${p.cover.id}.png" alt="Обложка"/>`,
    });
  for (const c of chapters) zip.file("OEBPS/" + c.name, xhtml(c.title, c.body));
  zip.file(
    "OEBPS/style.css",
    "body{font-family:serif;line-height:1.5}p{margin:.5em 0}img{max-width:100%;height:auto}table{border-collapse:collapse;width:100%}td{border:1px solid #888;padding:.3em}h1,h2{break-after:avoid}",
  );
  zip.file(
    "OEBPS/nav.xhtml",
    xhtml(
      "Содержание",
      `<nav epub:type="toc"><h1>${esc(p.title)}</h1><ol>${chapters.map((c) => `<li><a href="${c.name}">${esc(c.title)}</a></li>`).join("")}</ol></nav>`,
    ),
  );
  for (const a of p.assets.values()) zip.file("OEBPS/" + a.id + ".png", a.data);
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:${randomUUID()}</dc:identifier><dc:title>${esc(p.title)}</dc:title><dc:creator>${esc(p.author)}</dc:creator><dc:language>ru</dc:language><meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, "Z")}</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="style" href="style.css" media-type="text/css"/>${chapters.map((c) => `<item id="${c.id}" href="${c.name}" media-type="application/xhtml+xml"/>`).join("")}${[...p.assets.values()].map((a) => `<item id="${a.id}" href="${a.id}.png" media-type="image/png"${a === p.cover ? ' properties="cover-image"' : ""}/>`).join("")}</manifest><spine>${chapters.map((c) => `<itemref idref="${c.id}"/>`).join("")}</spine></package>`,
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
export async function generateDocx(data: ExportData): Promise<Buffer> {
  const p = await prepare(data);
  const align = {
    left: AlignmentType.LEFT,
    right: AlignmentType.RIGHT,
    center: AlignmentType.CENTER,
    justify: AlignmentType.JUSTIFIED,
  };
  const runs = (rs: Run[]): ParagraphChild[] =>
    rs.flatMap<ParagraphChild>((r) => {
      if (r.note) return [new FootnoteReferenceRun(r.note)];
      const texts = r.text.split("\n").map(
        (text, i) =>
          new TextRun({
            text,
            ...(i ? { break: 1 } : {}),
            bold: r.bold,
            italics: r.italic,
            underline: r.underline ? {} : undefined,
            strike: r.strike,
            color: r.color?.slice(1),
          }),
      );
      return r.link
        ? [new ExternalHyperlink({ link: r.link, children: texts })]
        : texts;
    });
  const image = (a: Asset) =>
    new ImageRun({
      data: a.data,
      type: "png",
      transformation: {
        width: a.width * Math.min(520 / a.width, 820 / a.height, 1),
        height: a.height * Math.min(520 / a.width, 820 / a.height, 1),
      },
    });
  const paragraphs = (bs: Block[]): (Paragraph | Table)[] =>
    bs.map((b) => {
      if (b.kind === "image") {
        const a = p.assets.get(b.src ?? "");
        return new Paragraph({ children: a ? [image(a)] : runs(b.runs) });
      }
      if (b.kind === "table")
        return new Table({
          rows: (b.rows ?? []).map(
            (row) =>
              new TableRow({
                children: row.map(
                  (cell) => new TableCell({ children: paragraphs(cell) }),
                ),
              }),
          ),
        });
      return new Paragraph({
        children: runs(b.runs),
        heading:
          b.kind === "heading"
            ? (Object.values(HeadingLevel)[
                Math.min(5, (b.level ?? 1) - 1)
              ] as typeof HeadingLevel.HEADING_1)
            : undefined,
        alignment: align[b.align ?? "left"],
        spacing: { after: 100 },
      });
    });
  const children: (Paragraph | Table)[] = [];
  if (p.cover) children.push(new Paragraph({ children: [image(p.cover)] }));
  children.push(new Paragraph({ text: p.title, heading: HeadingLevel.TITLE }));
  const sections: Array<{
    children: (Paragraph | Table)[];
    properties: {
      type: typeof SectionType.CONTINUOUS;
      footnoteProperties: { position: typeof FootnotePosition.SECTION_END };
    };
  }> = [];
  for (const [index, c] of p.chapters.entries()) {
    const section = index === 0 ? children : [];
    if (index !== 0 || c.title !== p.title)
      section.push(
        new Paragraph({
          text: c.title,
          heading:
            c.kind === "scene"
              ? HeadingLevel.HEADING_2
              : HeadingLevel.HEADING_1,
        }),
      );
    section.push(...paragraphs(c.blocks));
    sections.push({
      children: section,
      properties: {
        type: SectionType.CONTINUOUS,
        footnoteProperties: { position: FootnotePosition.SECTION_END },
      },
    });
  }
  return Packer.toBuffer(
    new Document({
      title: p.title,
      creator: p.author,
      styles: {
        default: {
          document: {
            run: { font: "DejaVu Sans", size: 24 },
            paragraph: { spacing: { line: 300 } },
          },
        },
      },
      footnotes: Object.fromEntries(
        p.notes.map((n) => [
          n.id,
          {
            children: [
              new Paragraph({ children: [new TextRun({ text: n.text })] }),
            ],
          },
        ]),
      ),
      sections,
    }),
  );
}
export async function generatePdf(data: ExportData): Promise<Buffer> {
  const p = await prepare(data);
  const pdf = new PDFDocument({
      size: "A4",
      margin: 54,
      bufferPages: true,
      info: { Title: p.title, Author: p.author },
    }),
    out: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    pdf.on("data", (v) => out.push(v));
    pdf.on("end", () => resolve(Buffer.concat(out)));
    pdf.on("error", reject);
  });
  pdf.registerFont(
    "regular",
    fileURLToPath(
      new URL("../../assets/fonts/DejaVuSans.ttf", import.meta.url),
    ),
  );
  pdf.registerFont(
    "bold",
    fileURLToPath(
      new URL("../../assets/fonts/DejaVuSans-Bold.ttf", import.meta.url),
    ),
  );
  pdf.font("regular");
  const image = (a: Asset) => {
    const scale = Math.min(487 / a.width, 650 / a.height, 1),
      width = a.width * scale,
      height = a.height * scale;
    if (pdf.y + height > pdf.page.height - 54) pdf.addPage();
    const top = pdf.y;
    if (top + height > pdf.page.height - 54)
      throw fail(
        "EXPORT_LAYOUT_INVALID",
        "Изображение не помещается на странице.",
        500,
      );
    pdf.image(a.data, 54, top, { width, height });
    pdf.x = 54;
    pdf.y = top + height + 12;
  };
  if (p.cover) {
    image(p.cover);
    pdf.addPage();
  }
  pdf.font("bold").fontSize(22).text(p.title).moveDown();
  const render = (bs: Block[]) => {
    for (const b of bs) {
      if (b.kind === "image") {
        const a = p.assets.get(b.src ?? "");
        if (a) image(a);
        continue;
      }
      if (b.kind === "table") {
        pdf.font("regular").fontSize(12).fillColor("#111111");
        for (const row of b.rows ?? []) {
          const width = (pdf.page.width - 108) / Math.max(1, row.length),
            texts = row.map((cell) => cell.map(textOf).join("\n"));
          const height = Math.max(
            24,
            ...texts.map(
              (t) =>
                pdf
                  .font("bold")
                  .heightOfString(t, { width: width - 12, lineGap: 3 }) + 12,
            ),
          );
          if (height > 650) {
            for (const cell of row) render(cell);
            continue;
          }
          if (pdf.y + height > pdf.page.height - 54) pdf.addPage();
          const top = pdf.y;
          row.forEach((cell, i) => {
            const x = 54 + i * width;
            pdf
              .lineWidth(0.5)
              .strokeColor("#777777")
              .rect(x, top, width, height)
              .stroke();
            pdf.x = x + 6;
            pdf.y = top + 6;
            for (const block of cell) {
              block.runs.forEach((run, j) =>
                pdf
                  .font(run.bold ? "bold" : "regular")
                  .fontSize(12)
                  .fillColor(run.color ?? "#111111")
                  .text(run.text, {
                    width: width - 12,
                    continued: j < block.runs.length - 1,
                    lineGap: 3,
                    underline: run.underline,
                    strike: run.strike,
                    oblique: run.italic,
                    link: run.link ?? null,
                  }),
              );
              pdf.x = x + 6;
            }
          });
          pdf.x = 54;
          pdf.y = top + height + 8;
        }
        continue;
      }
      const size =
        b.kind === "heading" ? Math.max(13, 20 - (b.level ?? 1)) : 12;
      b.runs.forEach((r, i) => {
        pdf
          .font(r.bold || b.kind === "heading" ? "bold" : "regular")
          .fontSize(size)
          .fillColor(r.color ?? "#111111")
          .text(r.text, {
            continued: i < b.runs.length - 1,
            align: b.align ?? "left",
            underline: r.underline,
            strike: r.strike,
            oblique: r.italic,
            link: r.link ?? null,
            lineGap: 3,
          });
      });
      if (!b.runs.length) pdf.text(" ");
      pdf.moveDown(0.4);
    }
  };
  for (const [index, c] of p.chapters.entries()) {
    if (pdf.y > 690) pdf.addPage();
    if (index !== 0 || c.title !== p.title)
      pdf
        .font("bold")
        .fontSize(c.kind === "scene" ? 15 : 18)
        .fillColor("#111111")
        .text(c.title)
        .moveDown(0.5);
    render(c.blocks);
    if (c.notes.length) {
      pdf.moveDown().font("bold").fontSize(15).text("Примечания");
      for (const n of c.notes)
        pdf.font("regular").fontSize(10).text(`[${n.id}] ${n.text}`);
    }
  }
  pdf.end();
  return result;
}
export async function generateFb2(data: ExportData): Promise<Buffer> {
  const p = await prepare(data);
  const run = (r: Run) => {
    let s = esc(r.text);
    if (r.bold) s = `<strong>${s}</strong>`;
    if (r.italic) s = `<emphasis>${s}</emphasis>`;
    if (r.strike) s = `<strikethrough>${s}</strikethrough>`;
    if (r.note) s = `<a type="note" l:href="#note${r.note}">${s}</a>`;
    else if (r.link) s = `<a l:href="${esc(r.link)}">${s}</a>`;
    return s;
  };
  const block = (b: Block): string => {
    if (b.kind === "image") {
      const a = p.assets.get(b.src ?? "");
      return a ? `<image l:href="#${a.id}"/>` : "";
    }
    if (b.kind === "table")
      return `<table>${b.rows?.map((r) => `<tr>${r.map((c) => `<td>${c.map((v) => v.runs.map(run).join("")).join(" ")}</td>`).join("")}</tr>`).join("")}</table>`;
    const tag = b.kind === "heading" ? "subtitle" : "p";
    return `<${tag}>${b.runs.map(run).join("").replace(/\n/g, " ") || "&#160;"}</${tag}>`;
  };
  const groups: Array<{
    root: Plan["chapters"][number];
    scenes: Plan["chapters"];
  }> = [];
  for (const c of p.chapters) {
    if (c.kind === "scene" && groups.length) groups.at(-1)!.scenes.push(c);
    else groups.push({ root: c, scenes: [] });
  }
  const content = (c: Plan["chapters"][number]) =>
    `<empty-line/>${c.blocks.map(block).join("")}${c.notes.length ? `<p><strong>Примечания</strong></p>${c.notes.map((n) => `<p id="note${n.id}">[${n.id}] ${esc(n.text)}</p>`).join("")}` : ""}`;
  const title = (c: Plan["chapters"][number]) =>
    `<title><p>${esc(c.title)}</p></title>`;
  const body = groups
    .map(({ root, scenes }, index) =>
      scenes.length
        ? `<section>${title(root)}${root.blocks.length || root.notes.length ? `<section id="ow-parent-content-${index}">${content(root)}</section>` : ""}${scenes.map((scene) => `<section>${title(scene)}${content(scene)}</section>`).join("")}</section>`
        : `<section>${title(root)}${content(root)}</section>`,
    )
    .join("");
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink"><description><title-info><genre>unrecognised</genre><author><nickname>${esc(p.author)}</nickname></author><book-title>${esc(p.title)}</book-title>${p.cover ? `<coverpage><image l:href="#${p.cover.id}"/></coverpage>` : ""}<lang>ru</lang></title-info><document-info><author><nickname>OpenWritter</nickname></author><date value="${new Date().toISOString().slice(0, 10)}">${new Date().toISOString().slice(0, 10)}</date><id>${randomUUID()}</id><version>1.0</version></document-info></description><body>${body || "<section><p> </p></section>"}</body>${[...p.assets.values()].map((a) => `<binary id="${a.id}" content-type="image/png">${a.data.toString("base64")}</binary>`).join("")}</FictionBook>`,
    "utf8",
  );
}
export async function assertExportArchive(buffer: Buffer, format: string) {
  if (format === "fb2") {
    const xml = buffer.toString("utf8");
    const invalid = () =>
      fail("EXPORT_INTEGRITY_FAILED", "Ошибка проверки FB2.", 500);
    if (XMLValidator.validate(xml) !== true) throw invalid();
    const root = new XMLParser().parse(xml)?.FictionBook;
    const genre = root?.description?.["title-info"]?.genre;
    const genres = new Set(
      [
        ...readFileSync(
          new URL("../../assets/fb2/FictionBookGenres.xsd", import.meta.url),
          "utf8",
        ).matchAll(/<xs:enumeration\s+value="([^"]+)"/g),
      ].map((m) => m[1]),
    );
    if (!genres.size || !genres.has(genre) || !root?.body) throw invalid();
    const checkSection = (section: any) => {
      if (!section || typeof section !== "object") return;
      if (
        section.section &&
        ["p", "poem", "subtitle", "cite", "empty-line", "table"].some(
          (key) => key in section,
        )
      )
        throw invalid();
      for (const child of [section.section].flat().filter(Boolean))
        checkSection(child);
    };
    for (const body of [root.body].flat())
      for (const section of [body.section].flat().filter(Boolean))
        checkSection(section);
  }
  if (format === "docx" || format === "epub") {
    const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
    if (
      !zip.file(format === "docx" ? "word/document.xml" : "OEBPS/content.opf")
    )
      throw fail(
        "EXPORT_INTEGRITY_FAILED",
        "Ошибка проверки готового файла.",
        500,
      );
  }
  if (format === "docx") {
    const zip = await JSZip.loadAsync(buffer);
    const xml = await zip.file("word/document.xml")!.async("string");
    for (const element of xml.matchAll(/<wp:extent\b[^>]*>/g)) {
      const width = Number(element[0].match(/cx="(\d+)"/)?.[1]),
        height = Number(element[0].match(/cy="(\d+)"/)?.[1]);
      if (!width || !height || width > 520 * 9525 || height > 820 * 9525)
        throw fail(
          "EXPORT_LAYOUT_INVALID",
          "Изображение не помещается на странице Word.",
          500,
        );
    }
  }
  if (
    format === "pdf" &&
    (!buffer.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
      !buffer.subarray(-32).includes(Buffer.from("%%EOF")))
  )
    throw fail("EXPORT_INTEGRITY_FAILED", "Ошибка проверки PDF.", 500);
}
