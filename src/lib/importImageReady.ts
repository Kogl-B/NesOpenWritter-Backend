import { importError } from "./manuscriptImport.js";
/** The document is committed only after the stored image is publicly readable. */
export async function assertImportedImageReady(
  url: string,
  fetcher: typeof fetch = fetch,
  pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetcher(url, {
        method: "HEAD",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok && r.headers.get("content-type")?.startsWith("image/")) return;
    } catch {}
    if (attempt < 2) await pause(250 * (attempt + 1));
  }
  throw importError(
    "Картинка сохранена, но пока недоступна для чтения. Импорт отменён без изменения книги; повторите позже.",
    "MANUSCRIPT_IMPORT_IMAGE_UNAVAILABLE",
    503,
  );
}
