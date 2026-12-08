export function checkedSpellingReview(raw: string, source: string): string {
  const start = raw.indexOf("{"),
    end = raw.lastIndexOf("}");
  let data: any;
  try {
    data = JSON.parse(raw.slice(start, end + 1));
  } catch {
    throw Error("ИИ вернул неверный формат проверки орфографии");
  }
  if (
    !Array.isArray(data?.issues) ||
    data.issues.length > 30 ||
    data.issues.some(
      (i: any) =>
        !i ||
        !["spelling", "typo", "punctuation", "repeat"].includes(i.kind) ||
        typeof i.quote !== "string" ||
        i.quote.length < 2 ||
        i.quote.length > 80 ||
        !source.includes(i.quote) ||
        typeof i.note !== "string" ||
        !i.note.trim() ||
        i.note.length > 200 ||
        typeof i.fix !== "string" ||
        i.fix.length > 80,
    )
  )
    throw Error("Замечания ИИ не подтверждены текстом главы");
  if (
    data.issues.some(
      (i: any) => i.fix.normalize("NFC") === i.quote.normalize("NFC"),
    )
  )
    throw Error(
      "SPELLING_REVIEW_NO_CHANGE: предложенное исправление повторяет исходник",
    );
  const quotes = data.issues.map((i: any) => i.quote);
  if (new Set(quotes).size !== quotes.length)
    throw Error(
      "SPELLING_REVIEW_DUPLICATE: повторное замечание к одному фрагменту",
    );
  return JSON.stringify({ issues: data.issues });
}
