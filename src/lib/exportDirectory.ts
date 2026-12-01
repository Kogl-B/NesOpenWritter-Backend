import { prisma } from "./prisma.js";
import { universeProjectId } from "./universe.js";
import { directoryCard, mapDirectoryReferences } from "./worldDirectory.js";
import type { SourceChapter } from "./bookExport.js";

/** Resolve only the referenced fields; public exports apply the same spoiler rules as the reader. */
export async function exportDirectoryChapters(
  projectId: string,
  chapters: SourceChapter[],
  reader?: { isBlocked: (id: string) => boolean },
) {
  const worldId = await universeProjectId(projectId);
  const world = await prisma.project.findUnique({
    where: { id: worldId },
    select: { settings: true },
  });
  return Promise.all(
    chapters.map(async (chapter) => {
      const refs = new Map<
        string,
        Parameters<Parameters<typeof mapDirectoryReferences>[1]>[0]
      >();
      let total = 0,
        valid = 0;
      const count = (n: any) => {
        if (!n || typeof n !== "object") return;
        if (n.type === "directoryReference") total++;
        if (Array.isArray(n.content)) n.content.forEach(count);
      };
      count(chapter.content);
      mapDirectoryReferences(chapter.content, (ref) => {
        valid++;
        const prior = refs.get(ref.id);
        if (prior && JSON.stringify(prior) !== JSON.stringify(ref))
          throw Object.assign(
            new Error(
              "Повторяющийся идентификатор справки с разными строками.",
            ),
            { statusCode: 422, code: "EXPORT_DIRECTORY_UNRESOLVED" },
          );
        refs.set(ref.id, ref);
        return ref;
      });
      if (total !== valid)
        throw Object.assign(
          new Error(
            "Повреждённая справочная вставка. Исправьте ссылку перед экспортом.",
          ),
          { statusCode: 422, code: "EXPORT_DIRECTORY_UNRESOLVED" },
        );
      const cards = new Map<string, unknown>();
      for (const ref of refs.values()) {
        const card = await directoryCard(
          worldId,
          world?.settings,
          ref,
          reader
            ? { ...reader, chapterId: chapter.id, bookId: projectId }
            : undefined,
        );
        if (!card && !reader)
          throw Object.assign(
            new Error(
              "Не найдена строка справочника «" +
                (ref.label ?? ref.rowId) +
                "». Исправьте ссылку перед экспортом.",
            ),
            { statusCode: 422, code: "EXPORT_DIRECTORY_UNRESOLVED" },
          );
        cards.set(
          ref.id,
          card ?? { table: "Справка", title: "Справка", fields: [] },
        );
      }
      return {
        ...chapter,
        content: mapDirectoryReferences(chapter.content, (ref) => ({
          type: "directoryReference",
          attrs: { ...ref, exportCard: cards.get(ref.id) },
        })),
      };
    }),
  );
}
