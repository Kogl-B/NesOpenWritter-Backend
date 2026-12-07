/**
 * Тарифы подписки — единый источник ограничений (проекты и место).
 * Базовая валюта цен — белорусский рубль (BYN); USD и RUB пересчитываются
 * по курсу НБ РБ (см. lib/currency.ts).
 * null-лимиты = безлимит (тариф «Команда», условия по договорённости).
 */
export type TierId =
  | 'test'
  | 'hobby'
  | 'amateur'
  | 'pro'
  | 'proplus'
  | 'promax'
  | 'team';

export interface TierDef {
  id: TierId;
  name: string;
  /** Цена в белорусских рублях за месяц; null — по договорённости. */
  priceByn: number | null;
  /** Максимум проектов (вселенных); null — безлимит. */
  projectLimit: number | null;
  /** Совместимость API: книги внутри проекта не имеют отдельного тарифного лимита. */
  bookLimit: number | null;
  /** Максимум занимаемого места в МБ; null — безлимит. */
  storageLimitMb: number | null;
  /** Одна фраза: для кого этот тариф. */
  summary: string;
  features: string[];
}

export const MB = 1024 * 1024;

export const TIERS: readonly TierDef[] = [
  {
    id: 'test',
    name: 'Тест',
    priceByn: 0,
    projectLimit: 2,
    bookLimit: null,
    storageLimitMb: 50,
    summary: 'Чтобы открыть сервис и написать первую сцену.',
    features: [
      'Рукопись, персонажи, карта и хронология',
      '2 проекта и 50 МБ',
      'Бесплатно и без срока',
    ],
  },
  {
    id: 'hobby',
    name: 'Хобби',
    priceByn: 5,
    projectLimit: 5,
    bookLimit: null,
    storageLimitMb: 150,
    summary: 'Для рассказа, цикла зарисовок или первой повести.',
    features: [
      '5 проектов и 150 МБ',
      'Связи персонажей, калькуляторы и вики',
      'История версий: видно, какой аккаунт сохранил текст',
      'Запас, если пишете для себя и не спешите',
    ],
  },
  {
    id: 'amateur',
    name: 'Любитель',
    priceByn: 15,
    projectLimit: 10,
    bookLimit: null,
    storageLimitMb: 500,
    summary: 'Для нескольких историй, которые ведутся одновременно.',
    features: [
      '10 проектов и 500 МБ',
      'Канбан, генераторы и доска расследований',
      'История версий: видно, какой аккаунт сохранил текст',
      'Места хватает на черновики и заметки мира',
    ],
  },
  {
    id: 'pro',
    name: 'Про',
    priceByn: 30,
    projectLimit: 20,
    bookLimit: null,
    storageLimitMb: 1000,
    summary: 'Для регулярной работы и подготовки текста к публикации.',
    features: [
      '20 проектов и 1 ГБ',
      'Экспорт книги и чтение рукописи целиком',
      'История версий: видно, какой аккаунт сохранил текст',
      'Роман с картой, хронологией и архивом',
    ],
  },
  {
    id: 'proplus',
    name: 'Про+',
    priceByn: 50,
    projectLimit: 40,
    bookLimit: null,
    storageLimitMb: 3000,
    summary: 'Для длинного цикла или общего мира на несколько книг.',
    features: [
      '40 проектов и 3 ГБ',
      'Экономика мира, расследования и большая вики',
      'История версий: видно, какой аккаунт сохранил текст',
      'Несколько связанных историй рядом',
    ],
  },
  {
    id: 'promax',
    name: 'Про макс',
    priceByn: 100,
    projectLimit: 100,
    bookLimit: null,
    storageLimitMb: 15360,
    summary: 'Для большого архива: много книг, карт и материалов.',
    features: [
      '100 проектов и 15 ГБ',
      'Все инструменты рукописи и мира',
      'История версий: видно, какой аккаунт сохранил текст',
      'Сюда помещается весь творческий архив',
    ],
  },
  {
    id: 'team',
    name: 'Команда',
    priceByn: null,
    projectLimit: null,
    bookLimit: null,
    storageLimitMb: null,
    summary: 'Для студии, редакции или соавторов с общими проектами.',
    features: [
      'Число проектов и место — по договорённости',
      'Роли: владелец, редактор и читатель',
      'История версий: видно, какой аккаунт сохранил текст',
      'Условия подбираются под вашу команду',
    ],
  },
] as const;

export const DEFAULT_TIER: TierId = 'test';

export function isTierId(v: unknown): v is TierId {
  return typeof v === 'string' && TIERS.some((t) => t.id === v);
}

export function getTier(id: string | null | undefined): TierDef {
  return TIERS.find((t) => t.id === id) ?? TIERS[0]!;
}

/** Реклама видна гостям и бесплатному тарифу. Платный тариф и «Команда» её не получают. */
export function tierShowsAds(plan: string | null | undefined): boolean {
  return getTier(plan).priceByn === 0;
}

/** История версий — у платного тарифа и у «Команды». Бесплатный «Тест» её не открывает. */
export function tierIncludesRevisionHistory(plan: string | null | undefined): boolean {
  const price = getTier(plan).priceByn;
  return price == null || price > 0;
}

/** Цена во всех валютах; null — по договорённости. USD/RUB — 2 знака. */
export function tierPrices(
  priceByn: number | null,
  bynPerUsd: number,
  bynPerRub: number
): { BYN: number; USD: number; RUB: number } | null {
  if (priceByn == null) return null;
  const round2 = (v: number) => Math.round(v * 100) / 100;
  return {
    BYN: priceByn,
    USD: round2(priceByn / bynPerUsd),
    RUB: round2(priceByn / bynPerRub),
  };
}
