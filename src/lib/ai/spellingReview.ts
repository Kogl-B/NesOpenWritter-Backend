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
  for (const issue of data.issues) {
    const before = issue.quote.match(/[\p{L}]+/gu) ?? [],
      after = issue.fix.match(/[\p{L}]+/gu) ?? [];
    if (
      before.length === after.length &&
      before.some((word: string, i: number) => {
        const replacement = after[i];
        if (
          word === replacement ||
          !(/^[А-ЯЁ]/u.test(word) && /^[А-ЯЁ]/u.test(replacement))
        )
          return false;
        const short = word.toLocaleLowerCase("ru").replace(/ыч$/u, "ич");
        const full = replacement
          .toLocaleLowerCase("ru")
          .replace(/(?:ов|ев)ич$/u, "ич");
        return short === full;
      })
    )
      throw Error(
        "SPELLING_REVIEW_NAME_VARIANT: разговорная форма имени или отчества не является опечаткой",
      );
  }
  const quotes = data.issues.map((i: any) => i.quote);
  if (new Set(quotes).size !== quotes.length)
    throw Error(
      "SPELLING_REVIEW_DUPLICATE: повторное замечание к одному фрагменту",
    );
  return JSON.stringify({ issues: data.issues });
}
