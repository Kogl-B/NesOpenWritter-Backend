import { randomUUID } from "node:crypto";
import { materializeExportAttachments } from "./bookExport.js";
import type { ImportNode } from "./manuscriptImport.js";
/** Treat a backup as untrusted input. Never restore commands or live foreign entity IDs. */
export function importJsonContent(value: unknown, depth = 0): ImportNode[] {
  if (depth > 64) throw new Error("Слишком глубокая вложенность JSON.");
  if (!value || typeof value !== "object") return [];
  const n = value as Record<string, any>;
  if (n.type === "directoryReference")
    return importJsonContent(
      materializeExportAttachments({ type: "doc", content: [n] }),
      depth + 1,
    );
  if (n.type === "text")
    return [
      {
        type: "text",
        text: String(n.text ?? ""),
        marks: Array.isArray(n.marks)
          ? n.marks
              .filter((m: any) =>
                [
                  "bold",
                  "italic",
                  "underline",
                  "strike",
                  "textStyle",
                  "link",
                ].includes(m.type),
              )
              .flatMap((m: any) => {
                if (m.type === "link") {
                  try {
                    const u = new URL(String(m.attrs?.href));
                    return ["http:", "https:", "mailto:"].includes(u.protocol)
                      ? [{ type: "link", attrs: { href: u.href } }]
                      : [];
                  } catch {
                    return [];
                  }
                }
                if (m.type === "textStyle")
                  return /^#[a-f\d]{6}$/i.test(m.attrs?.color ?? "")
                    ? [{ type: m.type, attrs: { color: m.attrs.color } }]
                    : [];
                return [{ type: m.type }];
              })
          : [],
      },
      ...(Array.isArray(n.marks)
        ? n.marks
            .filter(
              (m: any) =>
                ["footnote", "authorTip"].includes(m.type) &&
                typeof m.attrs?.text === "string",
            )
            .map((m: any) => ({
              type: "footnoteReference",
              attrs: { id: randomUUID(), text: m.attrs.text },
            }))
        : []),
    ];
  const children = Array.isArray(n.content)
    ? n.content.flatMap((c: any) => importJsonContent(c, depth + 1))
    : [];
  if (n.type === "image" || n.type === "resizableImage")
    return [
      {
        type: "image",
        attrs: {
          src: String(n.attrs?.src ?? ""),
          alt: String(n.attrs?.alt ?? ""),
        },
      },
    ];
  if (n.type === "footnoteReference" || n.type === "authorTip")
    return [
      {
        type: "footnoteReference",
        attrs: {
          id: String(n.attrs?.id ?? ""),
          text: String(n.attrs?.text ?? ""),
        },
      },
    ];
  if (["hardBreak", "horizontalRule"].includes(n.type))
    return [{ type: n.type }];
  if (
    [
      "paragraph",
      "heading",
      "bulletList",
      "orderedList",
      "listItem",
      "blockquote",
      "codeBlock",
      "table",
      "tableRow",
      "tableCell",
      "tableHeader",
    ].includes(n.type)
  )
    return [
      {
        type: n.type,
        content: children,
        ...(n.type === "heading"
          ? {
              attrs: {
                level: Math.max(1, Math.min(6, Number(n.attrs?.level) || 1)),
              },
            }
          : {}),
      },
    ];
  return children;
}
