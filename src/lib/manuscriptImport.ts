import { materializeExportAttachments } from "./bookExport.js";
import { importJsonContent } from "./importJsonContent.js";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import JSZip from "jszip";
import mammoth from "mammoth";
import MarkdownIt from "markdown-it";
import footnote from "markdown-it-footnote";
import { parseDocument, DomUtils } from "htmlparser2";
import sharp from "sharp";
import { portraitStorageUrl } from "./portraitThumb.js";

export type ImportNode = {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: ImportNode[];
};
export type ImportUnit = {
  key: string;
  title: string;
  kind: "chapter" | "scene";
  content: ImportNode;
};
export type ImportPlan = {
  format: string;
  title: string;
  sha256: string;
  units: ImportUnit[];
  warnings: string[];
  cover?: string;
  characters: number;
};
export const IMPORT_FILE_LIMIT = 20 * 1024 * 1024;
export const importError = (
  message: string,
  code = "MANUSCRIPT_IMPORT_INVALID",
  statusCode = 422,
) =>
  Object.assign(new Error(message), {
    code,
    statusCode,
    ...(statusCode >= 500 ? { incidentCode: code } : {}),
  });
const tag = (n: any) =>
  String(n.name ?? "")
    .split(":")
    .at(-1)!
    .toLowerCase();
const children = (n: any): any[] => n.children ?? [];
const plain = (n: any) => DomUtils.textContent(n).trim();
const attr = (n: any, k: string) =>
  String(
    n.attribs?.[k] ??
      Object.entries(n.attribs ?? {}).find(([name]) =>
        name.endsWith(":" + k),
      )?.[1] ??
      "",
  );
const p = (text: string): ImportNode => ({
  type: "paragraph",
  content: text ? [{ type: "text", text }] : [],
});
const doc = (content: ImportNode[]): ImportNode => ({
  type: "doc",
  content: content.length ? content : [p("")],
});
export const importText = (n: ImportNode): string =>
  n.text ??
  (n.content ?? [])
    .map(importText)
    .join(
      [
        "doc",
        "bulletList",
        "orderedList",
        "listItem",
        "table",
        "tableRow",
        "tableCell",
        "tableHeader",
        "blockquote",
      ].includes(n.type)
        ? "\n"
        : "",
    );
const safeHref = (s: string) => {
  try {
    const u = new URL(s);
    return ["https:", "http:", "mailto:"].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
};
const imageUri = (s: string) =>
  /^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z\d+/=\r\n]+$/i.test(s);
export function validateImportZip(buffer: Buffer) {
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--)
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw importError("Повреждённый архив документа.");
  const count = buffer.readUInt16LE(end + 10),
    offset = buffer.readUInt32LE(end + 16);
  if (count > 5000 || count === 65535)
    throw importError("Слишком много частей в документе.");
  let total = 0,
    pos = offset;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50)
      throw importError("Повреждена структура архива.");
    const packed = buffer.readUInt32LE(pos + 20),
      size = buffer.readUInt32LE(pos + 24),
      len = buffer.readUInt16LE(pos + 28),
      extra = buffer.readUInt16LE(pos + 30),
      comment = buffer.readUInt16LE(pos + 32),
      name = buffer.subarray(pos + 46, pos + 46 + len).toString();
    if (
      size > 24 * 1024 * 1024 ||
      (total += size) > 80 * 1024 * 1024 ||
      size / Math.max(1, packed) > 1000 ||
      /(^|[\\/])\.\.([\\/]|$)|^[\\/]|^[A-Za-z]:/.test(name)
    )
      throw importError(
        "Архив превышает безопасные ограничения импорта.",
        "MANUSCRIPT_IMPORT_LIMIT",
      );
    pos += 46 + len + extra + comment;
  }
}
function decodeText(buffer: Buffer, warnings: string[]) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe)
    return new TextDecoder("utf-16le").decode(buffer.subarray(2));
  if (buffer[0] === 0xfe && buffer[1] === 0xff)
    return new TextDecoder("utf-16be").decode(buffer.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true })
      .decode(buffer)
      .replace(/^\uFEFF/, "");
  } catch {
    warnings.push(
      "Кодировка текста распознана как Windows-1251. Проверьте текст перед подтверждением.",
    );
    return new TextDecoder("windows-1251").decode(buffer);
  }
}
export function assertImportHeadingSequence(
  expected: string[],
  actual: string[],
) {
  if (
    expected.length !== actual.length ||
    expected.some((name, i) => name !== actual[i])
  )
    throw importError(
      "Структура глав и сцен повреждена при разборе файла. Импорт остановлен; исходный текст не изменён.",
      "MANUSCRIPT_IMPORT_STRUCTURE_INVALID",
      500,
    );
}
export function unitsFromBlocks(
  input: ImportNode[],
  fallback: string,
  inferMarkdownTitle = false,
): { title: string; units: ImportUnit[] } {
  let blocks = [...input],
    title = fallback;
  const first = blocks[0];
  if (first?.type === "heading") {
    const firstText = importText(first).trim(),
      level = Number(first.attrs?.level ?? 1);
    const count = blocks.filter(
      (b) => b.type === "heading" && Number(b.attrs?.level ?? 1) === level,
    ).length;
    if (
      first.attrs?.documentTitle === true ||
      (inferMarkdownTitle &&
        count === 1 &&
        blocks.some(
          (b) => b.type === "heading" && Number(b.attrs?.level) > level,
        ))
    ) {
      title = firstText || fallback;
      blocks.shift();
    }
  }
  const headings = blocks.filter((b) => b.type === "heading");
  const level = Math.min(
    ...headings.map((b) => Number(b.attrs?.level ?? 1)),
    7,
  );
  const expectedHeadings = blocks
    .filter(
      (b) => b.type === "heading" && Number(b.attrs?.level ?? 1) <= level + 1,
    )
    .map((b) => importText(b).trim().slice(0, 300) || fallback);
  const hasIntroduction =
    expectedHeadings.length > 0 && blocks[0]?.type !== "heading";
  const units: ImportUnit[] = [];
  let current: ImportUnit | null = null;
  for (const b of blocks) {
    const l = Number(b.attrs?.level ?? 1);
    if (b.type === "heading" && l <= level + 1) {
      const kind = l === level ? "chapter" : "scene";
      if (!current && kind === "scene") continue;
      current = {
        key: "u" + units.length,
        title: importText(b).trim().slice(0, 300) || fallback,
        kind,
        content: doc([]),
      };
      current.content.content = [];
      units.push(current);
    } else {
      if (!current) {
        current = {
          key: "u" + units.length,
          title: headings.length ? "Вступление" : fallback,
          kind: "chapter",
          content: doc([]),
        };
        current.content.content = [];
        units.push(current);
      }
      current.content.content!.push(b);
    }
  }
  if (!units.length)
    units.push({
      key: "u0",
      title: fallback,
      kind: "chapter",
      content: doc(blocks),
    });
  if (units[0]) units[0].kind = "chapter";
  if (expectedHeadings.length)
    assertImportHeadingSequence(
      expectedHeadings,
      units.slice(hasIntroduction ? 1 : 0).map((u) => u.title),
    );
  return {
    title,
    units: units.map((u) => ({ ...u, content: doc(u.content.content ?? []) })),
  };
}
export function selectedImportUnits(
  plan: ImportPlan,
  options: {
    split: boolean;
    structure: "chapters" | "chapters-scenes";
    selected?: string[];
  },
): ImportUnit[] {
  const chosen = plan.units.filter(
    (u) => !options.selected || options.selected.includes(u.key),
  );
  if (!chosen.length) throw importError("Выберите хотя бы один раздел.");
  if (!options.split)
    return [
      {
        key: "all",
        title: plan.title,
        kind: "chapter",
        content: doc(
          chosen.flatMap((u) => [
            {
              type: "heading",
              attrs: { level: u.kind === "scene" ? 2 : 1 },
              content: [{ type: "text", text: u.title }],
            },
            ...(u.content.content ?? []),
          ]),
        ),
      },
    ];
  const result: ImportUnit[] = [];
  for (const u of chosen) {
    if (u.kind === "scene" && options.structure === "chapters" && result.length)
      result.at(-1)!.content.content!.push(
        {
          type: "heading",
          attrs: { level: 2 },
          content: [{ type: "text", text: u.title }],
        },
        ...(u.content.content ?? []),
      );
    else
      result.push({
        ...u,
        kind: result.length ? u.kind : "chapter",
        content: structuredClone(u.content),
      });
  }
  return result;
}
export async function parseManuscript(
  buffer: Buffer,
  filename: string,
): Promise<ImportPlan> {
  if (!buffer.length || buffer.length > IMPORT_FILE_LIMIT)
    throw importError(
      "Выберите непустой файл размером до 20 МБ.",
      "MANUSCRIPT_IMPORT_LIMIT",
    );
  const format = path.extname(filename).slice(1).toLowerCase();
  if (
    !["docx", "epub", "fb2", "txt", "md", "markdown", "pdf", "json"].includes(
      format,
    )
  )
    throw importError(
      "Поддерживаются DOCX, EPUB, FB2, TXT, Markdown, PDF и JSON OpenWritter.",
    );
  const warnings: string[] = [],
    fallback =
      path.basename(filename, path.extname(filename)).slice(0, 300) ||
      "Импортированная книга";
  let blocks: ImportNode[] = [],
    cover: string | undefined;
  let metadataTitle: string | undefined;
  const notes = new Map<string, string>(),
    binaries = new Map<string, string>();
  let base = "";
  const lookup = (href: string) =>
    notes.get(href.startsWith("#") ? base + href : href) ??
    notes.get(
      path.posix.normalize(path.posix.join(path.posix.dirname(base), href)),
    ) ??
    notes.get(href) ??
    notes.get(href.split("#").at(-1)!);
  const walk = (
    n: any,
    depth = 0,
    marks: ImportNode["marks"] = [],
    outlineDepth = 0,
  ): ImportNode[] => {
    if (depth > 64)
      throw importError("Слишком глубокая вложенность документа.");
    if (n.type === "text")
      return n.data
        ? [
            {
              type: "text",
              text: String(n.data).replace(
                /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,
                "",
              ),
              ...(marks.length ? { marks } : {}),
            },
          ]
        : [];
    const t = tag(n);
    if (
      [
        "script",
        "style",
        "iframe",
        "object",
        "embed",
        "head",
        "binary",
        "description",
        "annotation",
      ].includes(t)
    )
      return [];
    if (
      ["aside", "section", "ol", "li", "p"].includes(t) &&
      (/footnote|endnote/.test(attr(n, "class") + " " + attr(n, "type")) ||
        notes.has(attr(n, "id")) ||
        notes.has(base + "#" + attr(n, "id")))
    )
      return [];
    const href = attr(n, "href");
    if (t === "a" && lookup(href))
      return [
        {
          type: "footnoteReference",
          attrs: { id: randomUUID(), text: lookup(href)! },
        },
      ];
    if (
      t === "a" &&
      /backlink|footnote-backref/.test(attr(n, "role") + " " + attr(n, "class"))
    )
      return [];
    const mm = [...marks];
    for (const [type, names] of [
      ["bold", ["b", "strong"]],
      ["italic", ["i", "em", "emphasis"]],
      ["underline", ["u"]],
      ["strike", ["s", "del", "strike", "strikethrough"]],
    ] as const)
      if ((names as readonly string[]).includes(t)) mm.push({ type });
    if (t === "a") {
      const link = safeHref(href);
      if (link) mm.push({ type: "link", attrs: { href: link } });
    }
    const color = /color\s*:\s*(#[\da-f]{6})\b/i.exec(attr(n, "style"));
    if (color) mm.push({ type: "textStyle", attrs: { color: color[1] } });
    if (t === "br") return [{ type: "hardBreak" }];
    if (t === "img" || t === "image") {
      let src = attr(n, "src") || href;
      if (src.startsWith("#")) src = binaries.get(src.slice(1)) ?? "";
      else if (!imageUri(src)) {
        const key = path.posix.normalize(
          path.posix.join(path.posix.dirname(base), src),
        );
        src = binaries.get(key) ?? "";
      }
      if (
        !imageUri(src) &&
        !portraitStorageUrl(src, process.env.R2_PUBLIC_BASE_URL)
      ) {
        warnings.push(
          "Внешнее или неподдерживаемое изображение пропущено: файл не содержит его байты.",
        );
        return [];
      }
      return [{ type: "image", attrs: { src, alt: attr(n, "alt") } }];
    }
    const c = children(n).flatMap((x) =>
      walk(x, depth + 1, mm, outlineDepth + (t === "section" ? 1 : 0)),
    );
    if (/^h[1-6]$/.test(t) || t === "subtitle")
      return [
        {
          type: "heading",
          attrs: {
            level: t === "subtitle" ? 2 : Number(t[1]),
            ...(attr(n, "class").includes("ow-document-title")
              ? { documentTitle: true }
              : {}),
          },
          content: c.filter((x) =>
            ["text", "hardBreak", "footnoteReference"].includes(x.type),
          ),
        },
        ...c.filter(
          (x) => !["text", "hardBreak", "footnoteReference"].includes(x.type),
        ),
      ];
    if (t === "title")
      return [
        {
          type: "heading",
          attrs: { level: Math.min(6, Math.max(1, outlineDepth)) },
          content: c.filter((x) => x.type !== "paragraph").length
            ? c
            : c.flatMap((x) => x.content ?? []),
        },
      ];
    if (
      t === "p" ||
      (t === "div" &&
        c.every((x) =>
          ["text", "hardBreak", "footnoteReference"].includes(x.type),
        ))
    ) {
      const align = /text-align\s*:\s*(left|right|center|justify)/i.exec(
        attr(n, "style"),
      )?.[1];
      const out: ImportNode[] = [];
      let inline: ImportNode[] = [];
      const flush = () => {
        if (inline.length) {
          out.push({
            type: "paragraph",
            ...(align ? { attrs: { textAlign: align } } : {}),
            content: inline,
          });
          inline = [];
        }
      };
      for (const x of c) {
        if (["text", "hardBreak", "footnoteReference"].includes(x.type))
          inline.push(x);
        else {
          flush();
          out.push(x);
        }
      }
      flush();
      return out.length ? out : [p("")];
    }
    if (t === "table")
      return [
        { type: "table", content: c.filter((x) => x.type === "tableRow") },
      ];
    if (t === "tr")
      return [
        {
          type: "tableRow",
          content: c.filter((x) =>
            ["tableCell", "tableHeader"].includes(x.type),
          ),
        },
      ];
    if (t === "td" || t === "th")
      return [
        {
          type: t === "th" ? "tableHeader" : "tableCell",
          attrs: {
            colspan: Math.max(1, Math.min(20, Number(attr(n, "colspan")) || 1)),
            rowspan: Math.max(1, Math.min(50, Number(attr(n, "rowspan")) || 1)),
          },
          content: c.some((x) => x.type === "paragraph")
            ? c
            : [{ type: "paragraph", content: c }],
        },
      ];
    if (t === "ul" || t === "ol")
      return c.length
        ? [
            {
              type: t === "ul" ? "bulletList" : "orderedList",
              ...(t === "ol"
                ? { attrs: { start: Number(attr(n, "start")) || 1 } }
                : {}),
              content: c,
            },
          ]
        : [];
    if (t === "li")
      return [
        {
          type: "listItem",
          content: c.some((x) => x.type === "paragraph")
            ? c
            : [{ type: "paragraph", content: c }],
        },
      ];
    if (t === "blockquote") return [{ type: "blockquote", content: c }];
    if (t === "pre")
      return [
        {
          type: "codeBlock",
          content: [{ type: "text", text: DomUtils.textContent(n) }],
        },
      ];
    if (t === "hr") return [{ type: "horizontalRule" }];
    return c;
  };
  const collect = (root: any, file: string) => {
    const all = DomUtils.findAll((n: any) => !!n.attribs?.id, children(root));
    for (const n of all) {
      const id = attr(n, "id");
      if (
        ["aside", "li", "section"].includes(tag(n)) &&
        (/^(?:footnote|endnote|fn|note)[-_\d]/i.test(id) ||
          /footnote/.test(attr(n, "type") + " " + attr(n, "class")))
      ) {
        const value = children(n)
          .filter(
            (x) =>
              tag(x) !== "title" &&
              !(tag(x) === "a" && /back/.test(attr(x, "class"))),
          )
          .map(DomUtils.textContent)
          .join("")
          .replace(/\s*[↑↩]$/, "")
          .trim();
        notes.set(file + "#" + id, value);
        notes.set(id, value);
      }
    }
  };
  if (format === "json") {
    let source: any;
    try {
      source = JSON.parse(decodeText(buffer, warnings));
    } catch {
      throw importError("JSON-файл повреждён.");
    }
    if (
      !Array.isArray(source?.chapters) ||
      !source.chapters.length ||
      source.chapters.length > 1000
    )
      throw importError("Нужен JSON-экспорт OpenWritter с главами.");
    metadataTitle =
      typeof source.project?.name === "string"
        ? source.project.name
        : undefined;
    for (const c of source.chapters) {
      blocks.push(
        {
          type: "heading",
          attrs: { level: c.kind === "scene" ? 2 : 1 },
          content: [{ type: "text", text: String(c.title ?? "Без названия") }],
        },
        ...importJsonContent(materializeExportAttachments(c.content)),
      );
    }
  } else if (format === "txt") {
    const text = decodeText(buffer, warnings);
    blocks = text
      .replace(/\r\n?/g, "\n")
      .split(/\n\s*\n/)
      .flatMap((chunk) =>
        chunk.split("\n").map((line) =>
          /^(?:глава|часть|пролог|эпилог)(?=\s|$|[.:])/i.test(line.trim())
            ? {
                type: "heading",
                attrs: { level: 1 },
                content: [{ type: "text", text: line.trim() }],
              }
            : /^сцена(?=\s|$|[.:])/i.test(line.trim())
              ? {
                  type: "heading",
                  attrs: { level: 2 },
                  content: [{ type: "text", text: line.trim() }],
                }
              : /^\[Фото: ([^\]]*)\] (https:\/\/\S+)$/.test(line.trim())
                ? (() => {
                    const m = /^\[Фото: ([^\]]*)\] (https:\/\/\S+)$/.exec(
                      line.trim(),
                    )!;
                    return portraitStorageUrl(
                      m[2]!,
                      process.env.R2_PUBLIC_BASE_URL,
                    )
                      ? { type: "image", attrs: { src: m[2], alt: m[1] } }
                      : p(line);
                  })()
                : p(line),
        ),
      );
  } else if (format === "md" || format === "markdown") {
    const root = parseDocument(
      new MarkdownIt({ html: true, linkify: false })
        // markdown-it 15 ships its own parser types; the plugin declaration still
        // references @types/markdown-it 14. Its runtime contract is covered by
        // native footnote round-trip tests; adapt only this external boundary.
        .use(footnote as unknown as (parser: InstanceType<typeof MarkdownIt>) => void)
        .render(decodeText(buffer, warnings)),
    );
    collect(root, "");
    blocks = children(root).flatMap((n) => walk(n));
  } else if (format === "docx") {
    validateImportZip(buffer);
    const result = await mammoth.convertToHtml(
      { buffer },
      {
        externalFileAccess: false,
        styleMap: ["p[style-name='Title'] => h1.ow-document-title:fresh"],
        convertImage: mammoth.images.imgElement(async (image) => ({
          src: `data:${image.contentType};base64,${await image.read("base64")}`,
        })),
      },
    );
    warnings.push(...result.messages.map((m) => m.message).slice(0, 10));
    const root = parseDocument(result.value);
    collect(root, "");
    blocks = children(root).flatMap((n) => walk(n));
  } else if (format === "epub") {
    validateImportZip(buffer);
    const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
    const container = zip.file("META-INF/container.xml");
    if (!container) throw importError("EPUB не содержит описания книги.");
    const cr = parseDocument(await container.async("string"), {
      xmlMode: true,
    });
    const rf = DomUtils.findOne(
      (n: any) => tag(n) === "rootfile",
      children(cr),
      true,
    );
    const opfPath = attr(rf ?? {}, "full-path");
    const opf = zip.file(opfPath);
    if (!opf) throw importError("Не найдено оглавление EPUB.");
    const op = parseDocument(await opf.async("string"), { xmlMode: true });
    const titleNode = DomUtils.findOne(
      (n: any) => tag(n) === "title",
      children(op),
      true,
    );
    if (titleNode) metadataTitle = plain(titleNode);
    const items = DomUtils.findAll((n: any) => tag(n) === "item", children(op));
    const manifest = new Map(items.map((n) => [attr(n, "id"), n]));
    for (const item of items.filter((n) =>
      attr(n, "media-type").startsWith("image/"),
    )) {
      const file = path.posix.normalize(
          path.posix.join(
            path.posix.dirname(opfPath),
            decodeURIComponent(attr(item, "href")),
          ),
        ),
        entry = zip.file(file);
      if (entry)
        binaries.set(
          file,
          `data:${attr(item, "media-type")};base64,${await entry.async("base64")}`,
        );
      if (attr(item, "properties").includes("cover-image"))
        cover = binaries.get(file);
    }
    const files: { file: string; root: any }[] = [];
    for (const item of DomUtils.findAll(
      (n: any) => tag(n) === "itemref",
      children(op),
    )) {
      const m = manifest.get(attr(item, "idref"));
      if (!m) throw importError("Повреждён порядок разделов EPUB.");
      const file = path.posix.normalize(
          path.posix.join(
            path.posix.dirname(opfPath),
            decodeURIComponent(attr(m, "href").split("#")[0]!),
          ),
        ),
        entry = zip.file(file);
      if (!entry)
        throw importError("EPUB содержит ссылку на отсутствующий раздел.");
      const root = parseDocument(await entry.async("string"));
      files.push({ file, root });
      collect(root, file);
    }
    for (const f of files) {
      base = f.file;
      if (/(?:cover|title_page)\.(?:xhtml|html)$/i.test(base)) continue;
      const body =
        DomUtils.findOne(
          (n: any) => tag(n) === "body",
          children(f.root),
          true,
        ) ?? f.root;
      blocks.push(...children(body).flatMap((n) => walk(n)));
    }
  } else if (format === "fb2") {
    const root = parseDocument(decodeText(buffer, warnings), { xmlMode: true });
    const titleNode = DomUtils.findOne(
      (n: any) => tag(n) === "book-title",
      children(root),
      true,
    );
    if (titleNode) metadataTitle = plain(titleNode);
    const bodies = DomUtils.findAll(
      (n: any) => tag(n) === "body",
      children(root),
    );
    if (!bodies.length) throw importError("Файл не является книгой FB2.");
    for (const bin of DomUtils.findAll(
      (n: any) => tag(n) === "binary",
      children(root),
    )) {
      const mime = attr(bin, "content-type"),
        value = plain(bin).replace(/\s/g, "");
      if (mime.startsWith("image/"))
        binaries.set(attr(bin, "id"), `data:${mime};base64,${value}`);
    }
    for (const body of bodies.filter((n) => attr(n, "name") === "notes"))
      for (const n of DomUtils.findAll(
        (n: any) => tag(n) === "section" && !!attr(n, "id"),
        children(body),
      ))
        notes.set(
          attr(n, "id"),
          children(n)
            .filter((x) => tag(x) !== "title")
            .map(DomUtils.textContent)
            .join("")
            .trim(),
        );
    for (const n of DomUtils.findAll(
      (n: any) => tag(n) === "p" && /^note\d+$/.test(attr(n, "id")),
      children(root),
    ))
      notes.set(attr(n, "id"), plain(n).replace(/^\[\d+\]\s*/, ""));
    for (const body of bodies.filter((n) => attr(n, "name") !== "notes"))
      blocks.push(...children(body).flatMap((n) => walk(n)));
    const cp = DomUtils.findOne(
      (n: any) => tag(n) === "coverpage",
      children(root),
      true,
    );
    const img =
      cp &&
      DomUtils.findOne((n: any) => tag(n) === "image", children(cp), true);
    if (img) cover = binaries.get(attr(img, "href").replace(/^#/, ""));
  } else {
    warnings.push(
      "PDF: текст и встроенные растровые изображения. Заголовки определяются по размеру шрифта; проверьте структуру. Таблицы, точная вёрстка и связи сносок не восстанавливаются. Для сканов требуется OCR.",
    );
    const canvas = await import("@napi-rs/canvas");
    for (const key of ["DOMMatrix", "ImageData", "Path2D"] as const)
      if (!(globalThis as any)[key])
        (globalThis as any)[key] = (canvas as any)[key];
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      disableFontFace: true,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
    });
    try {
      const pdf = await task.promise;
      const metadata = await pdf.getMetadata();
      const pdfTitle = (metadata.info as { Title?: unknown }).Title;
      if (typeof pdfTitle === "string") metadataTitle = pdfTitle;

      if (pdf.numPages > 500)
        throw importError("PDF содержит более 500 страниц.");
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i),
          text = await page.getTextContent();
        const placed: Array<{ y: number; node: ImportNode }> = [];
        let line = "",
          lineY = 0,
          height = 0;
        const flush = () => {
          if (line.trim()) {
            const t = line.trim();
            const h =
              height >= 17
                ? 1
                : height >= 14 && !/^Примечания$/.test(t)
                  ? 2
                  : 0;
            placed.push({
              y: lineY,
              node: h
                ? {
                    type: "heading",
                    attrs: {
                      level: h,
                      ...(t === metadataTitle && height >= 20
                        ? { documentTitle: true }
                        : {}),
                    },
                    content: [{ type: "text", text: t }],
                  }
                : p(t),
            });
          }
          line = "";
          height = 0;
        };
        for (const item of text.items) {
          if (!("str" in item)) continue;
          const y = item.transform[5] ?? 0;
          if (line && Math.abs(y - lineY) > 2) flush();
          if (!line) lineY = y;
          line += item.str;
          height = Math.max(height, item.height);
          if (item.hasEOL) flush();
        }
        flush();
        const ops = await page.getOperatorList();
        let matrix = [1, 0, 0, 1, 0, 0];
        const stack: number[][] = [];
        const multiply = (a: number[], b: number[]) => [
          a[0]! * b[0]! + a[2]! * b[1]!,
          a[1]! * b[0]! + a[3]! * b[1]!,
          a[0]! * b[2]! + a[2]! * b[3]!,
          a[1]! * b[2]! + a[3]! * b[3]!,
          a[0]! * b[4]! + a[2]! * b[5]! + a[4]!,
          a[1]! * b[4]! + a[3]! * b[5]! + a[5]!,
        ];
        for (let k = 0; k < ops.fnArray.length; k++) {
          const op = ops.fnArray[k],
            args = ops.argsArray[k];
          if (op === pdfjs.OPS.save) stack.push([...matrix]);
          else if (op === pdfjs.OPS.restore) matrix = stack.pop() ?? matrix;
          else if (op === pdfjs.OPS.transform) matrix = multiply(matrix, args);
          else if (
            op === pdfjs.OPS.paintImageXObject ||
            op === pdfjs.OPS.paintInlineImageXObject
          ) {
            const img: any =
              op === pdfjs.OPS.paintInlineImageXObject
                ? args[0]
                : await new Promise((resolve) =>
                    page.objs.get(args[0], resolve),
                  );
            if (!img?.data || !img.width || !img.height) {
              warnings.push("Одно из изображений PDF не удалось извлечь.");
              continue;
            }
            if (img.width * img.height > 40000000)
              throw importError(
                "Изображение PDF превышает 40 миллионов пикселей.",
              );
            let raw = Buffer.from(img.data),
              channels: 1 | 3 | 4 = img.kind === 2 ? 3 : img.kind === 3 ? 4 : 1;
            if (img.kind === 1) {
              const gray = Buffer.alloc(img.width * img.height);
              for (let y = 0; y < img.height; y++)
                for (let x = 0; x < img.width; x++)
                  gray[y * img.width + x] =
                    raw[y * Math.ceil(img.width / 8) + (x >> 3)]! &
                    (128 >> (x % 8))
                      ? 255
                      : 0;
              raw = gray;
            }
            const png = await sharp(raw, {
              raw: { width: img.width, height: img.height, channels },
            })
              .png()
              .toBuffer();
            placed.push({
              y: matrix[5]! + Math.abs(matrix[3]!),
              node: {
                type: "image",
                attrs: {
                  src: "data:image/png;base64," + png.toString("base64"),
                  alt: "Изображение PDF",
                },
              },
            });
          }
        }
        blocks.push(...placed.sort((a, b) => b.y - a.y).map((x) => x.node));
      }
    } catch (e) {
      if ((e as Error).name === "PasswordException")
        throw importError(
          "PDF защищён паролем. Сохраните незашифрованную копию.",
        );
      throw e;
    } finally {
      await task.destroy();
    }
  }
  // Whitespace between HTML blocks is formatting, not a document paragraph.
  blocks = blocks.flatMap((n) =>
    n.type === "text" ? (n.text?.trim() ? [p(n.text)] : []) : [n],
  );
  let nodes = 0,
    imageBytes = 0;
  const imageCache = new Map<string, string>();
  const normalize = async (n: ImportNode): Promise<void> => {
    if (++nodes > 150000)
      throw importError(
        "Документ содержит слишком много элементов.",
        "MANUSCRIPT_IMPORT_LIMIT",
      );
    if (n.type === "image") {
      const src = String(n.attrs?.src ?? "");
      let normalized = imageCache.get(src);
      if (!normalized) {
        let data: Buffer;
        const owned = portraitStorageUrl(src, process.env.R2_PUBLIC_BASE_URL);
        if (owned) {
          const response = await fetch(owned, {
            redirect: "error",
            signal: AbortSignal.timeout(10000),
          });
          if (!response.ok || !response.body)
            throw importError("Фотография из хранилища недоступна.");
          const chunks: Uint8Array[] = [];
          let size = 0;
          for await (const part of response.body) {
            size += part.byteLength;
            if (size > 24 * 1024 * 1024)
              throw importError("Фотография превышает 24 МБ.");
            chunks.push(part);
          }
          data = Buffer.concat(chunks);
        } else data = Buffer.from(src.split(",")[1] ?? "", "base64");
        // Check the bytes before libvips: an image MIME label does not make SVG
        // or another document safe to render as an embedded raster image.
        const raster =
          data
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
          (data[0] === 255 && data[1] === 216 && data[2] === 255) ||
          ["GIF87a", "GIF89a"].includes(
            data.subarray(0, 6).toString("ascii"),
          ) ||
          (data.subarray(0, 4).toString("ascii") === "RIFF" &&
            data.subarray(8, 12).toString("ascii") === "WEBP");
        if ((!imageUri(src) && !owned) || !raster)
          throw importError(
            "Вложенное изображение должно быть PNG, JPEG, GIF или WebP. Сохраните его в одном из этих форматов.",
          );
        imageBytes += data.length;
        if (imageBytes > 24 * 1024 * 1024)
          throw importError("Изображения документа превышают 24 МБ.");
        const b = await sharp(data, { limitInputPixels: 40000000 })
          .rotate()
          .resize({
            width: 1600,
            height: 2000,
            fit: "inside",
            withoutEnlargement: true,
          })
          .png()
          .toBuffer();
        normalized = "data:image/png;base64," + b.toString("base64");
        imageCache.set(src, normalized);
      }
      n.attrs = { ...n.attrs, src: normalized };
    }
    for (const c of n.content ?? []) await normalize(c);
  };
  for (const b of blocks) await normalize(b);
  if (cover) {
    const n: ImportNode = { type: "image", attrs: { src: cover } };
    await normalize(n);
    cover = String(n.attrs!.src);
  }
  if (
    blocks[0]?.type === "image" &&
    blocks[1]?.type === "heading" &&
    blocks[2]?.type === "heading"
  ) {
    cover ??= String(blocks.shift()!.attrs!.src);
  }
  const characters = blocks.map(importText).join("\n").trim().length;
  if (!characters && !blocks.some((n) => n.type === "image"))
    throw importError(
      format === "pdf"
        ? "В PDF нет извлекаемого текста. Для скана сначала выполните распознавание текста."
        : "В файле не найден текст.",
    );
  if (characters > 2000000)
    throw importError("Документ содержит более 2 миллионов символов.");
  const result = unitsFromBlocks(
    blocks,
    fallback,
    format === "md" || format === "markdown",
  );
  if (result.units.length > 1000)
    throw importError("В документе более 1000 разделов.");
  return {
    format,
    ...result,
    title: metadataTitle || result.title,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    warnings: [...new Set(warnings)],
    cover,
    characters,
  };
}
