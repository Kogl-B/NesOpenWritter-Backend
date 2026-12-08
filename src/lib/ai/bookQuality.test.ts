import test from "node:test";
import assert from "node:assert/strict";
import { checkedBookExtraction } from "./bookExtract.js";
import { checkedSpellingReview } from "./spellingReview.js";
const empty = { characters: [], events: [], materials: [], tables: [] };
test("regression: a correction must change its source quote", () => {
  const quote = "И, повторив слово «Тётка», он вышел.";
  assert.throws(
    () =>
      checkedSpellingReview(
        JSON.stringify({
          issues: [
            { quote, fix: quote, note: "Нет запятых", kind: "punctuation" },
          ],
        }),
        quote,
      ),
    /SPELLING_REVIEW_NO_CHANGE/,
  );
});
test("regression: aliases require their own attribution evidence", () => {
  const source = "Незнакомец сел. Старик кот зевнул.";
  assert.throws(
    () =>
      checkedBookExtraction(
        JSON.stringify({
          ...empty,
          characters: [
            {
              name: "Незнакомец",
              aliases: ["старик"],
              quote: "Незнакомец сел.",
            },
          ],
        }),
        source,
      ),
    /BOOK_ALIAS_EVIDENCE_REQUIRED/,
  );
});
test("regression: duration cannot become an event date", () => {
  const source = "Целый час гусь ходил по кругу.";
  const result = checkedBookExtraction(
    JSON.stringify({
      ...empty,
      events: [
        {
          name: "Ученье",
          description: source,
          at: "Целый час",
          quote: source,
          characters: [],
        },
      ],
    }),
    source,
  );
  assert.equal(result.events[0]!.at, "");
});
test("regression: event membership needs participant evidence, not a mention list", () => {
  const source = "Тётка проверила, не съел ли хозяин лапку.";
  assert.throws(
    () =>
      checkedBookExtraction(
        JSON.stringify({
          ...empty,
          characters: [{ name: "Хозяин", aliases: [], quote: source }],
          events: [
            {
              name: "Проверка",
              description: source,
              at: "",
              quote: source,
              characters: ["Хозяин"],
            },
          ],
        }),
        source,
      ),
    /BOOK_PARTICIPANT_EVIDENCE_REQUIRED/,
  );
});
test("state and nickname evidence survive validation, negated death fails", () => {
  const source = "Каштанка стала Тёткой. Иван Иваныч умер.";
  const result = checkedBookExtraction(
    JSON.stringify({
      ...empty,
      characters: [
        {
          name: "Иван Иваныч",
          aliases: [],
          quote: "Иван Иваныч умер.",
          state: { value: "dead", quote: "Иван Иваныч умер." },
        },
      ],
    }),
    source,
  );
  assert.equal(result.characters[0]!.state?.value, "dead");
  assert.throws(
    () =>
      checkedBookExtraction(
        JSON.stringify({
          ...empty,
          characters: [
            {
              name: "Иван",
              aliases: [],
              quote: "Иван не умер.",
              state: { value: "dead", quote: "Иван не умер." },
            },
          ],
        }),
        "Иван не умер.",
      ),
    /BOOK_STATE_EVIDENCE_INVALID/,
  );
});

test("identity resolver distinguishes roles and resolves explicit nickname across chapters", async () => {
  const { resolveBookCharacter } = await import("../bookCharacterIdentity.js");
  const parse = (c: any) =>
    checkedBookExtraction(
      JSON.stringify({ ...empty, characters: [c] }),
      c.quote,
    ).characters[0]!;
  const people = [
    { id: "luka", name: "Лука Александрыч", metadata: { aliases: ["хозяин"] } },
    {
      id: "dog",
      name: "Каштанка",
      metadata: {
        bookVerifiedAliases: ["Тётка"],
        bookNicknameAliases: ["Тётка"],
        bookIdentityKeys: [{ bookId: "book", key: "dog-key" }],
      },
    },
  ];
  assert.equal(
    resolveBookCharacter(
      people,
      parse({ name: "Незнакомец", quote: "Незнакомец пришёл." }),
      "book",
    ),
    undefined,
  );
  const dog = parse({
    name: "Тётка",
    quote: "Собаку назвали Тётка. Тётка уснула.",
    aliases: [],
    aliasEvidence: [
      {
        alias: "Тётка",
        kind: "nickname",
        quote: "Собаку назвали Тётка. Тётка уснула.",
      },
    ],
  });
  assert.equal(resolveBookCharacter(people, dog, "book")?.id, "dog");
  const other = [
    { id: "a", name: "Анна", metadata: {} },
    { id: "b", name: "Анна", metadata: {} },
  ];
  assert.throws(
    () =>
      resolveBookCharacter(
        other,
        parse({ name: "Анна", quote: "Анна пришла." }),
        "book",
      ),
    /BOOK_IDENTITY_AMBIGUOUS/,
  );
});

test("roles cannot poison verified aliases and a real nickname is preserved", () => {
  const source = "Иван, хозяин дома, вошёл. Собаку назвали Тётка.";
  const result = checkedBookExtraction(
    JSON.stringify({
      ...empty,
      characters: [
        {
          name: "Иван",
          quote: "Иван, хозяин дома, вошёл.",
          aliases: ["хозяин"],
          aliasEvidence: [
            {
              alias: "хозяин",
              kind: "role",
              quote: "Иван, хозяин дома, вошёл.",
            },
          ],
        },
        {
          name: "Собака",
          quote: "Собаку назвали Тётка.",
          aliases: ["Тётка"],
          aliasEvidence: [
            {
              alias: "Тётка",
              kind: "nickname",
              quote: "Собаку назвали Тётка.",
            },
          ],
        },
      ],
    }),
    source,
  );
  assert.deepEqual(result.characters[0]!.aliases, []);
  assert.deepEqual(result.characters[1]!.aliases, ["Тётка"]);
});

test("regression: literary patronymics are not spelling errors", () => {
  for (const [quote, fix] of [
    ["Фёдор Тимофеич", "Фёдор Тимофеевич"],
    ["Иван Иваныч", "Иван Иванович"],
  ])
    assert.throws(
      () =>
        checkedSpellingReview(
          JSON.stringify({
            issues: [
              { quote, fix, kind: "spelling", note: "Развернуть отчество" },
            ],
          }),
          quote!,
        ),
      /SPELLING_REVIEW_NAME_VARIANT/,
    );
  assert.equal(
    JSON.parse(
      checkedSpellingReview(
        JSON.stringify({
          issues: [
            {
              quote: "Севодня",
              fix: "Сегодня",
              kind: "spelling",
              note: "Опечатка",
            },
          ],
        }),
        "Севодня тепло",
      ),
    ).issues.length,
    1,
  );
});

test("source references resolve to the original text, invented references fail", () => {
  const raw = {
    ...empty,
    characters: [
      {
        name: "Иван",
        sourceId: "s1",
        biography: { text: "Пришёл.", sourceId: "s1" },
      },
    ],
  };
  const r = checkedBookExtraction(
    JSON.stringify(raw),
    "Иван пришёл.\n\nПётр ушёл.",
  );
  assert.equal(r.characters[0]!.quote, "Иван пришёл.");
  assert.equal(r.characters[0]!.biography!.quote, "Иван пришёл.");
  assert.throws(
    () =>
      checkedBookExtraction(
        JSON.stringify({
          ...empty,
          characters: [{ name: "Иван", sourceId: "s99" }],
        }),
        "Иван пришёл.",
      ),
    /BOOK_SOURCE_REFERENCE_INVALID/,
  );
});
test("regression: a known carpenter cannot become the unnamed sleeping customer", () => {
  const raw = {
    ...empty,
    characters: [
      {
        name: "Лука Александрыч",
        identityKey: "luka",
        quote: "Тут спал заказчик.",
      },
    ],
  };
  assert.throws(
    () =>
      checkedBookExtraction(JSON.stringify(raw), "Тут спал заказчик.", [
        { name: "Лука Александрыч", identityKey: "luka", aliases: [] },
      ]),
    /BOOK_IDENTITY_UNGROUNDED/,
  );
});

test("current pipeline requires indexed evidence and accepts inflected nicknames", () => {
  const raw = {
    ...empty,
    characters: [
      {
        name: "Каштанка",
        sourceId: "s1",
        aliases: ["Тётка"],
        aliasEvidence: [{ alias: "Тётка", kind: "nickname", sourceId: "s1" }],
      },
    ],
  };
  const result = checkedBookExtraction(
    JSON.stringify(raw),
    "Каштанку звали Тёткой.",
    [],
    true,
  );
  assert.deepEqual(result.characters[0]!.aliases, ["Тётка"]);
  assert.throws(
    () =>
      checkedBookExtraction(
        JSON.stringify({
          ...empty,
          characters: [{ name: "Иван" }],
        }),
        "Иван пришёл.",
        [],
        true,
      ),
    /BOOK_SOURCE_REFERENCE_REQUIRED/,
  );
});

test("damaged JSON syntax is repaired without accepting invented source references", () => {
  const raw =
    '{"characters":[{"name":"Иван","sourceId":"s1"} {"name":"Пётр","sourceId":"s2"}],"events":[],"materials":[],"tables":[]}';
  assert.equal(
    checkedBookExtraction(raw, "Иван пришёл.\n\nПётр ушёл.", [], true)
      .characters.length,
    2,
  );
  assert.throws(
    () =>
      checkedBookExtraction(
        raw.replace("s2", "s999"),
        "Иван пришёл.\n\nПётр ушёл.",
        [],
        true,
      ),
    /BOOK_SOURCE_REFERENCE_INVALID/,
  );
});
test("a deceased replacement is a mention, not a participant, even if the model mislabeled it", () => {
  const raw = {
    characters: [
      {
        name: "Иван",
        sourceId: "s1",
        state: { value: "dead", sourceId: "s1" },
      },
    ],
    events: [
      {
        name: "Объявление",
        description: "Собака заменит покойного Ивана.",
        sourceId: "s1",
        participants: [{ name: "Иван", role: "actor", sourceId: "s1" }],
      },
    ],
    materials: [],
    tables: [],
  };
  const r = checkedBookExtraction(
    JSON.stringify(raw),
    "Собака заменит покойного Ивана.",
    [],
    true,
  );
  assert.deepEqual(r.events[0]!.characters, []);
  assert.equal(r.events[0]!.mentions[0]!.name, "Иван");
  const again = checkedBookExtraction(
    JSON.stringify(r),
    "Собака заменит покойного Ивана.",
    [],
    true,
  );
  assert.equal(again.events[0]!.mentions.length, 1);
  assert.deepEqual(again, r);
});
test("mentioned figures do not become actors; actual actors retain their evidence", () => {
  const raw = {
    characters: [
      { name: "Анна", sourceId: "s1" },
      { name: "Иван", sourceId: "s1" },
    ],
    events: [
      {
        name: "Размышление",
        description: "Анна вспоминает Ивана.",
        sourceId: "s1",
        participants: [
          { name: "Анна", role: "actor", sourceId: "s1" },
          { name: "Иван", role: "mentioned", sourceId: "s1" },
        ],
      },
    ],
    materials: [],
    tables: [],
  };
  const r = checkedBookExtraction(
    JSON.stringify(raw),
    "Анна думает об Иване.",
    [],
    true,
  );
  assert.deepEqual(r.events[0]!.characters, ["Анна"]);
  assert.equal(r.events[0]!.mentions[0]!.name, "Иван");
});

test("short identity references and uniquely grounded names resolve on the server", () => {
  const known = [
    { identityKey: "opaque-ivan", name: "Иван Иваныч", aliases: [] },
    { identityKey: "opaque-fedor", name: "Фёдор Тимофеич", aliases: [] },
  ];
  const source = "Фёдор Тимофеич вошёл.";
  for (const identityKey of ["p2", "opaque-ivan", "typo-in-opaque-key", ""]) {
    const r = checkedBookExtraction(
      JSON.stringify({
        ...empty,
        characters: [{ name: "Фёдор Тимофеич", identityKey, sourceId: "s1" }],
      }),
      source,
      known,
      true,
    );
    assert.equal(r.characters[0]!.identityKey, "opaque-fedor");
  }
  assert.throws(
    () =>
      checkedBookExtraction(
        JSON.stringify({
          ...empty,
          characters: [{ name: "Хозяин", identityKey: "typo", sourceId: "s1" }],
        }),
        "Хозяин вошёл.",
        known,
        true,
      ),
    /BOOK_IDENTITY_REFERENCE_INVALID/,
  );
});

test("canonicalizing a verified nickname preserves event links to that person", () => {
  const raw = {
    characters: [{ name: "Тётка", identityKey: "p1", sourceId: "s1" }],
    events: [
      {
        name: "Сон",
        description: "Тётка уснула.",
        sourceId: "s1",
        participants: [{ name: "Тётка", sourceId: "s1" }],
      },
    ],
    materials: [],
    tables: [],
  };
  const result = checkedBookExtraction(
    JSON.stringify(raw),
    "Тётка уснула.",
    [{ name: "Каштанка", aliases: ["Тётка"], identityKey: "dog" }],
    true,
  );
  assert.equal(result.characters[0]!.name, "Каштанка");
  assert.deepEqual(result.events[0]!.characters, ["Каштанка"]);
});

test("descriptive unnamed labels remain valid after saving and re-reading", () => {
  const raw = {
    ...empty,
    characters: [
      { name: "мохнатый старый пудель с бельмом на глазу", sourceId: "s1" },
    ],
  };
  const source =
    "Прибежал мохнатый старый пудель, которого она видела днём, с бельмом на глазу.";
  const first = checkedBookExtraction(JSON.stringify(raw), source, [], true);
  first.characters[0]!.identityKey = "poodle";
  assert.doesNotThrow(() =>
    checkedBookExtraction(
      JSON.stringify(first),
      source,
      [{ name: first.characters[0]!.name, identityKey: "poodle", aliases: [] }],
      true,
    ),
  );
});

test("new unqualified roles that may duplicate a known person require identity review", () => {
  const known = [
    {
      identityKey: "trainer",
      name: "Незнакомец",
      aliases: [],
      description: "Новый хозяин собаки, учит животных.",
    },
  ];
  const source = "Хозяин покормил собаку.";
  assert.throws(
    () =>
      checkedBookExtraction(
        JSON.stringify({
          ...empty,
          characters: [{ name: "хозяин", sourceId: "s1" }],
        }),
        source,
        known,
        true,
      ),
    /BOOK_IDENTITY_ROLE_REVIEW_REQUIRED/,
  );
  const result = checkedBookExtraction(
    JSON.stringify({
      ...empty,
      characters: [{ name: "Незнакомец", identityKey: "p1", sourceId: "s1" }],
    }),
    source,
    known,
    true,
  );
  assert.equal(result.characters[0]!.identityKey, "trainer");
});

test("verified physical labels resolve named animals without promoting generic human roles to names", () => {
  const known = [
    {
      identityKey: "pig",
      name: "Хавронья Ивановна",
      aliases: [],
      description: "Артистка.",
      labels: ["свинья"],
    },
  ];
  const source = "Свинья спала.";
  const raw = {
    ...empty,
    characters: [{ name: "свинья", identityKey: "p1", sourceId: "s1" }],
  };
  const first = checkedBookExtraction(JSON.stringify(raw), source, known, true);
  assert.equal(first.characters[0]!.name, "Хавронья Ивановна");
  assert.doesNotThrow(() =>
    checkedBookExtraction(JSON.stringify(first), source, known, true),
  );
});

test("physical identity labels match whole animal words rather than word fragments", async () => {
  const { animalIdentityLabels } = await import("../bookCharacterIdentity.js");
  assert.deepEqual(animalIdentityLabels("Человек, который носит фрак."), []);
  assert.deepEqual(animalIdentityLabels("Чёрная, очень некрасивая свинья."), [
    "свинья",
  ]);
  assert.deepEqual(animalIdentityLabels("Белый кот."), ["кот"]);
});

test("valid original quotes are indexed losslessly, known nicknames need no invented new evidence", () => {
  const raw = {
    ...empty,
    characters: [
      {
        name: "Каштанка",
        identityKey: "p1",
        sourceId: "s1",
        aliases: ["Тётка"],
        aliasEvidence: [{ alias: "Тётка", kind: "nickname" }],
        habits: { text: "Спит.", quote: "Тётка уснула." },
      },
    ],
  };
  const r = checkedBookExtraction(
    JSON.stringify(raw),
    "Тётка уснула.",
    [{ name: "Каштанка", identityKey: "dog", aliases: ["Тётка"] }],
    true,
  );
  assert.equal(r.characters[0]!.habits!.sourceId, "s1");
  assert.deepEqual(r.characters[0]!.aliases, ["Тётка"]);
});

test("repair feedback enumerates all missing evidence fields in one attempt", () => {
  const raw = {
    ...empty,
    characters: [
      {
        name: "Иван",
        sourceId: "s1",
        appearance: { text: "Красный плащ" },
        habits: { text: "Чай" },
        outlook: { text: "Верит" },
      },
    ],
  };
  assert.throws(
    () => checkedBookExtraction(JSON.stringify(raw), "Иван пришёл.", [], true),
    (error: any) =>
      ["appearance", "habits", "outlook"].every((k) =>
        error.message.includes(k),
      ),
  );
});
