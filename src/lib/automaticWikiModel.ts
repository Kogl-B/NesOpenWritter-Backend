export type WikiSource =
  | "world"
  | "characters"
  | "cartographer"
  | "wiki"
  | "items";
export interface WikiField {
  label: string;
  value: string;
  referenceKeys?: string[];
}
export interface WikiSummary {
  key: string;
  title: string;
  category: string;
  source: WikiSource;
  kind: string;
  excerpt: string;
  updatedAt: string;
  hasImage: boolean;
}
export interface WikiArticle extends WikiSummary {
  fields: WikiField[];
  images: { url: string; alt: string }[];
  related: { key: string; title: string; category: string }[];
  geometry?: [number, number][];
  shape?: string;
  sourceLabel: string;
}
export interface WikiInput {
  project: { id: string; name: string; updatedAt: unknown; settings: unknown };
  characters: Record<string, unknown>[];
  locations: Record<string, unknown>[];
  maps: Record<string, unknown>[];
  drawings: Record<string, unknown>[];
  pages: Record<string, unknown>[];
  relations: Record<string, unknown>[];
  items?: Record<string, unknown>[];
}
export const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const items = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const text = (v: unknown): string =>
  typeof v === "string"
    ? v
    : typeof v === "number" || typeof v === "boolean"
      ? String(v)
      : "";
const date = (v: unknown) => (v instanceof Date ? v.toISOString() : text(v));
const plain = (v: unknown) =>
  text(v)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
export const keyOf = (kind: string, ...ids: string[]) =>
  [kind, ...ids.map(encodeURIComponent)].join(":");
export function wikiImage(value: unknown): string | null {
  const v = text(value).trim();
  if (/^https?:\/\/[^\s<>]+$/i.test(v)) return v;
  if (/^\/(?!\/)[^\s<>\\]+$/.test(v)) return v;
  if (
    v.length <= 8_000_000 &&
    /^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z\d+/=\r\n]+$/i.test(v)
  )
    return v;
  return null;
}
const labels: Record<string, string> = {
  profession: "Занятие",
  appearance: "Внешность",
  height: "Рост",
  weight: "Вес",
  age: "Возраст",
  race: "Раса",
  species: "Вид",
  description: "Описание",
  personality: "Характер",
  history: "История",
  birthplace: "Место рождения",
  dossier: "Досье",
  blood: "Происхождение",
  lineage: "Род",
  culture: "Культура",
  religion: "Религия",
  notes: "Заметки",
  goals: "Цели",
  motivation: "Мотивация",
  secret: "Тайна",
};
function metadataFields(value: unknown, prefix = "", depth = 0): WikiField[] {
  if (depth > 3) return [];
  return Object.entries(record(value)).flatMap(([key, val]) => {
    if (
      key.startsWith("_") ||
      [
        "cardBlocks",
        "blockOrder",
        "ai",
        "image",
        "portrait",
        "portraitPath",
        "photo",
        "icon",
        "color",
      ].includes(key)
    )
      return [];
    const label = prefix + (labels[key] ?? key);
    if (Array.isArray(val)) {
      const v = val.map(text).filter(Boolean).join("\n");
      return v ? [{ label, value: v }] : [];
    }
    if (val && typeof val === "object")
      return metadataFields(val, label + " · ", depth + 1);
    return text(val).trim() ? [{ label, value: text(val) }] : [];
  });
}
export function wikiGeometry(value: unknown): [number, number][] {
  const v = record(value);
  const src = Array.isArray(value)
    ? value
    : items(v.points).length
      ? items(v.points)
      : items(v.coordinates).length
        ? items(v.coordinates)
        : [v];
  return src.slice(0, 10000).flatMap((p) => {
    const a = Array.isArray(p) ? p : [record(p).x, record(p).y];
    return typeof a[0] === "number" &&
      Number.isFinite(a[0]) &&
      typeof a[1] === "number" &&
      Number.isFinite(a[1])
      ? [[a[0], a[1]] as [number, number]]
      : [];
  });
}
export function assertWikiProjection(
  articles: WikiArticle[],
  expectedRows: number,
  report: (code: string) => void,
) {
  if (
    new Set(articles.map((a) => a.key)).size !== articles.length ||
    articles.filter((a) => a.kind === "row").length !== expectedRows
  ) {
    report("WIKI_PROJECTION_INVARIANT");
    throw new Error("WIKI_PROJECTION_INVARIANT");
  }
}
export function buildWiki(
  input: WikiInput,
  allowed: ReadonlySet<WikiSource>,
  report: (code: string) => void = () => {},
) {
  const result: WikiArticle[] = [];
  const settings = record(input.project.settings);
  const refs = new Map<string, { key: string; title: string }>();
  if (allowed.has("characters"))
    for (const c of input.characters)
      refs.set(text(c.id), {
        key: keyOf("character", text(c.id)),
        title: text(c.name),
      });
  if (allowed.has("cartographer"))
    for (const c of input.locations)
      refs.set(text(c.id), {
        key: keyOf("location", text(c.id)),
        title: text(c.name),
      });
  if (allowed.has("items"))
    for (const c of input.items ?? [])
      refs.set(text(c.id), {
        key: keyOf("item", text(c.id)),
        title: text(c.name),
      });
  const add = (
    kind: string,
    id: string,
    title: string,
    category: string,
    source: WikiSource,
    fields: WikiField[],
    images: WikiArticle["images"] = [],
    extra: Partial<WikiArticle> = {},
  ) => {
    fields = fields.filter((f) => f.value.trim());
    result.push({
      key: id,
      title,
      kind,
      category,
      source,
      fields,
      images,
      related: [],
      excerpt: plain(fields.map((f) => f.value).join(" ")).slice(0, 230),
      hasImage: images.length > 0,
      updatedAt: date(input.project.updatedAt),
      sourceLabel: category,
      ...extra,
    });
  };
  let expectedRows = 0;
  if (allowed.has("world")) {
    if (text(settings.worldNotes).trim())
      add("notes", "notes", "О мире", "Обзор мира", "world", [
        { label: "Описание мира", value: text(settings.worldNotes) },
      ]);
    for (const raw of items(settings.worldTables)) {
      const table = record(raw),
        cols = items(table.columns).map(record);
      const tableId = text(table.id),
        category = text(table.title) || "Мир";
      for (const rawRow of items(table.rows)) {
        const row = record(rawRow),
          cells = record(row.cells);
        if (!text(row.id)) continue;
        const titleCol =
          cols.find(
            (c) =>
              /^(название|имя|наименование|документ|объект|заголовок)$/i.test(
                text(c.name),
              ) && text(cells[text(c.id)]).trim(),
          ) ??
          cols.find(
            (c) =>
              !["photo", "character", "place", "item"].includes(text(c.kind)) &&
              text(cells[text(c.id)]).trim(),
          );
        if (!titleCol) continue;
        expectedRows++;
        const title = text(cells[text(titleCol.id)]),
          fields: WikiField[] = [],
          images: WikiArticle["images"] = [];
        for (const col of cols) {
          const val = cells[text(col.id)],
            label = text(col.name) || "Сведения";
          if (col.kind === "photo") {
            const url = wikiImage(val);
            if (url) images.push({ url, alt: title });
            continue;
          }
          if (["character", "place", "item"].includes(text(col.kind))) {
            const ref = refs.get(text(val));
            if (ref)
              fields.push({
                label,
                value: ref.title,
                referenceKeys: [ref.key],
              });
            continue;
          }
          if (col.id !== titleCol.id && text(val).trim())
            fields.push({
              label,
              value:
                col.kind === "checkbox"
                  ? text(val) === "true"
                    ? "Да"
                    : text(val) === "false"
                      ? "Нет"
                      : text(val)
                  : text(val),
            });
        }
        add(
          "row",
          keyOf("row", tableId, text(row.id)),
          title,
          category,
          "world",
          fields,
          images,
          { sourceLabel: category },
        );
      }
    }
  }
  if (allowed.has("characters"))
    for (const c of input.characters) {
      const fields: WikiField[] = [
        ["Кратко", c.summary],
        ["Биография", c.biography],
        ["Сторона", c.faction],
        [
          "Пол",
          (
            { male: "Мужской", female: "Женский", other: "Другой" } as Record<
              string,
              string
            >
          )[text(c.gender)] ?? c.gender,
        ],
        [
          "Статус",
          (
            { alive: "Жив", dead: "Мёртв", unknown: "Неизвестен" } as Record<
              string,
              string
            >
          )[text(c.status)] ?? c.status,
        ],
        ["Дата рождения", c.dateOfBirth],
        ["Дата смерти", c.dateOfDeath],
        ["Черты", items(c.traits).map(text).join("\n")],
        ["Способности", items(c.abilities).map(text).join("\n")],
      ].map(([label, value]) => ({ label: text(label), value: text(value) }));
      fields.push(...metadataFields(c.metadata));
      for (const r of input.relations) {
        const target =
          text(r.fromCharacterId) === text(c.id)
            ? text(r.toCharacterId)
            : text(r.toCharacterId) === text(c.id)
              ? text(r.fromCharacterId)
              : "";
        const ref = refs.get(target);
        if (ref)
          fields.push({
            label: text(r.relationType) || "Связь",
            value:
              ref.title +
              (text(r.description) ? " — " + text(r.description) : ""),
            referenceKeys: [ref.key],
          });
      }
      const image = wikiImage(c.portraitPath);
      add(
        "character",
        keyOf("character", text(c.id)),
        text(c.name),
        "Персонажи",
        "characters",
        fields,
        image ? [{ url: image, alt: text(c.name) }] : [],
        { updatedAt: date(c.updatedAt) },
      );
    }
  if (allowed.has("cartographer")) {
    for (const l of input.locations) {
      const image = wikiImage(
        record(l.metadata).image ?? record(l.metadata).photo,
      );
      add(
        "location",
        keyOf("location", text(l.id)),
        text(l.name),
        "Локации",
        "cartographer",
        [
          { label: "Описание", value: text(l.description) },
          {
            label: "Тип",
            value:
              (
                {
                  place: "Место",
                  city: "Город",
                  town: "Поселение",
                  region: "Регион",
                  country: "Страна",
                  area: "Область",
                } as Record<string, string>
              )[text(l.kind)] ?? text(l.kind),
          },
          { label: "Координата X", value: text(l.coordX) },
          { label: "Координата Y", value: text(l.coordY) },
          ...metadataFields(l.metadata),
        ],
        image ? [{ url: image, alt: text(l.name) }] : [],
        { updatedAt: date(l.updatedAt) },
      );
    }
    for (const [list, kind, category] of [
      [input.maps, "map", "Объекты карты"],
      [input.drawings, "drawing", "Рисунки карты"],
    ] as const)
      for (const m of list) {
        const ref = refs.get(text(m.locationId));
        add(
          kind,
          keyOf(kind, text(m.id)),
          text(m.name),
          category,
          "cartographer",
          [
            { label: "Описание", value: text(m.description) },
            ...(ref
              ? [
                  {
                    label: "Локация",
                    value: ref.title,
                    referenceKeys: [ref.key],
                  },
                ]
              : []),
            ...metadataFields(m.metadata),
          ],
          [],
          {
            geometry: wikiGeometry(m.geometry ?? m.payload),
            shape: text(m.kind) || "line",
            updatedAt: date(m.updatedAt),
          },
        );
      }
  }
  if (allowed.has("items"))
    for (const item of input.items ?? []) {
      const url = wikiImage(item.imagePath);
      add(
        "item",
        keyOf("item", text(item.id)),
        text(item.name),
        "Предметы",
        "items",
        [
          { label: "Кратко", value: text(item.summary) },
          { label: "Описание", value: text(item.description) },
          { label: "Тип", value: text(item.category) },
          ...metadataFields(item.metadata),
        ],
        url ? [{ url, alt: text(item.name) }] : [],
        { updatedAt: date(item.updatedAt) },
      );
    }
  if (allowed.has("wiki"))
    for (const p of input.pages)
      add(
        "article",
        keyOf("article", text(p.id)),
        text(p.title),
        text(p.category) || "Авторские статьи",
        "wiki",
        [{ label: "Статья", value: text(p.content) }],
        [],
        { updatedAt: date(p.updatedAt) },
      );
  result.sort(
    (a, b) =>
      a.title.localeCompare(b.title, "ru") || a.key.localeCompare(b.key),
  );
  const named = new Map<string, WikiArticle[]>();
  for (const a of result) {
    const name = a.title.toLocaleLowerCase("ru");
    if (name.length >= 3) named.set(name, [...(named.get(name) ?? []), a]);
  }
  for (const article of result) {
    const related = new Map<string, WikiArticle>();
    for (const f of article.fields)
      for (const k of f.referenceKeys ?? []) {
        const found = result.find((a) => a.key === k);
        if (found) related.set(k, found);
      }
    const prose = article.fields
      .map((f) => f.value)
      .join(" ")
      .toLocaleLowerCase("ru");
    for (const [name, found] of named)
      if (
        prose.includes(name) &&
        found.length === 1 &&
        found[0]!.key !== article.key
      )
        related.set(found[0]!.key, found[0]!);
    article.related = [...related.values()].map((a) => ({
      key: a.key,
      title: a.title,
      category: a.category,
    }));
  }
  assertWikiProjection(result, expectedRows, report);
  return result;
}
export function summarizeWiki(article: WikiArticle): WikiSummary {
  const { key, title, category, source, kind, excerpt, updatedAt, hasImage } =
    article;
  return { key, title, category, source, kind, excerpt, updatedAt, hasImage };
}
export function searchWiki(
  articles: WikiArticle[],
  query: string,
  category = "",
) {
  const words = query
    .toLocaleLowerCase("ru")
    .replace(/ё/g, "е")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return articles.filter(
    (a) =>
      (!category || a.category === category) &&
      words.every((q) =>
        (
          a.title +
          " " +
          a.category +
          " " +
          a.fields.map((f) => f.value).join(" ")
        )
          .toLocaleLowerCase("ru")
          .replace(/ё/g, "е")
          .includes(q),
      ),
  );
}
