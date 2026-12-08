import { checkedBookExtraction } from "./ai/bookExtract.js";
import { obj } from "./bookExtractionApply.js";
import { reportBookProcessingFailure } from "./bookProcessingFailure.js";
const reported = new Set<string>();
/** Historical raw responses stay intact; every read and apply uses the same evidence rules. */
export async function publicBookReport(
  job: { id: string; projectId: string; request: unknown; result: unknown },
  userId: string,
  reporter = reportBookProcessingFailure,
) {
  const result = obj(job.result);
  if (result.qualityVersion !== 4 || !result.extraction) return result;
  try {
    return {
      ...result,
      extraction: checkedBookExtraction(
        JSON.stringify(result.extraction),
        String(obj(job.request).context),
        [
          ...(result.identityContext ?? []),
          ...(result.extraction.characters ?? []).filter(
            (c: any) => c.identityKey,
          ),
        ],
        true,
      ),
      validationError: null,
    };
  } catch (error) {
    if (!reported.has(job.id)) {
      await reporter(
        userId,
        job.projectId,
        job.id,
        "BOOK_REPORT_PROJECTION_INVALID",
        error,
      );
      reported.add(job.id);
    }
    return {
      ...result,
      validationError:
        "Отчёт не прошёл проверку исходных данных. Обработайте главу заново.",
      applyError: "BOOK_REPORT_PROJECTION_INVALID",
    };
  }
}
