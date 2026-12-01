import { parentPort, workerData, Worker } from "node:worker_threads";
import {
  parseManuscript,
  importError,
  type ImportPlan,
} from "./manuscriptImport.js";
if (parentPort) {
  parseManuscript(Buffer.from(workerData.bytes), workerData.filename)
    .then((plan) => parentPort!.postMessage({ plan }))
    .catch((error) =>
      parentPort!.postMessage({
        error: {
          message: error.message,
          statusCode: error.statusCode ?? 422,
          code: error.code ?? "MANUSCRIPT_IMPORT_INVALID",
        },
      }),
    );
}
export async function parseImportFile(
  bytes: Buffer,
  filename: string,
): Promise<ImportPlan> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL(
        "./manuscriptImportWorker" +
          (import.meta.url.endsWith(".ts") ? ".ts" : ".js"),
        import.meta.url,
      ),
      {
        workerData: { bytes, filename },
        resourceLimits: { maxOldGenerationSizeMb: 256 },
      },
    );
    const timeout = setTimeout(() => {
      void worker.terminate();
      reject(
        importError(
          "Не удалось разобрать файл за 30 секунд. Попробуйте меньший документ.",
          "MANUSCRIPT_IMPORT_TIMEOUT",
        ),
      );
    }, 30000);
    worker.once("message", (result) => {
      clearTimeout(timeout);
      void worker.terminate();
      if (result.error)
        reject(
          importError(
            result.error.message,
            result.error.code,
            result.error.statusCode,
          ),
        );
      else resolve(result.plan);
    });
    worker.once("error", (error) => {
      clearTimeout(timeout);
      reject(importError("Не удалось прочитать документ: " + error.message));
    });
    worker.once("exit", (code) => {
      clearTimeout(timeout);
      if (code !== 0) reject(importError("Обработка документа прервана."));
    });
  });
}
