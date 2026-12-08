import type { BookExtraction } from "./ai/bookExtract.js";
type Person = { id: string; name: string; metadata: unknown };
export const identity = (s: string) =>
  s
    .normalize("NFKC")
    .toLocaleLowerCase("ru")
    .replace(/ё/gu, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const role =
  /^(?:(?:новый|старый|старик|белый|серый|чёрный|черный|молодой)\s+)?(?:хозяин|хозяйка|незнакомец|заказчик|столяр|переплетчик|кум|кот|гусь|собака|пес|псина|рыжик|собачка|свинья|старик|старуха|рассказчик|доктор|врач|мать|отец|жена|генеральша|прислуга|дети|горничная|извозчик|урядник|теткa|тетка|няня|дворник|просители)$/u;
const obj = (x: unknown): Record<string, any> =>
  x && typeof x === "object" && !Array.isArray(x) ? (x as any) : {};
export function isRole(name: string) {
  return role.test(identity(name));
}
export function resolveBookCharacter(
  people: Person[],
  c: BookExtraction["characters"][number],
  bookId: string,
): Person | undefined {
  const keyed = c.identityKey
    ? people.filter((p) =>
        (obj(p.metadata).bookIdentityKeys ?? []).some(
          (k: any) => k.bookId === bookId && k.key === c.identityKey,
        ),
      )
    : [];
  if (keyed.length > 1) throw Error("BOOK_IDENTITY_AMBIGUOUS: " + c.name);
  if (keyed.length === 1) return keyed[0];
  const strong = (name: string) =>
    !isRole(name) ||
    c.aliasEvidence.some(
      (e) => identity(e.alias) === identity(name) && e.kind === "nickname",
    );
  const wanted = [c.name, ...c.aliases].filter(strong).map(identity);
  const found = people.filter((p) => {
    const meta = obj(p.metadata);
    return [p.name, ...(meta.bookVerifiedAliases ?? [])]
      .filter((n) => !isRole(n) || (meta.bookNicknameAliases ?? []).includes(n))
      .some((n) => wanted.includes(identity(n)));
  });
  if (found.length > 1) throw Error("BOOK_IDENTITY_AMBIGUOUS: " + c.name);
  return found[0];
}

export function animalIdentityLabels(appearance: string): string[] {
  const words = appearance.toLocaleLowerCase("ru").match(/\p{L}+/gu) ?? [];
  const patterns: Record<string, RegExp> = {
    кот: /^(?:кот(?:а|у|ом|е|ы|ов)?|кошк(?:а|и|у|ой|е))$/u,
    гусь: /^гус(?:ь|я|ю|ем|е|и|ей)$/u,
    свинья: /^свин(?:ья|ьи|ью|ьей|ье)$/u,
    собака: /^собак(?:а|и|у|ой|е)$/u,
    пудель: /^пудел(?:ь|я|ю|ем|е)$/u,
  };
  return Object.entries(patterns)
    .filter(([, re]) => words.some((w) => re.test(w)))
    .map(([label]) => label);
}
