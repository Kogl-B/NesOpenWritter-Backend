export function compactCatalogHome<Card extends { id: string }, Widgets>(home: {
  recommended: Card[];
  shelves: Record<string, Card[]>;
  widgets?: Widgets;
}) {
  const cards = new Map<string, Card>();
  const ids = (items: Card[]) => items.map((card) => {
    cards.set(card.id, card);
    return card.id;
  });

  return {
    recommended: ids(home.recommended),
    shelves: Object.fromEntries(Object.entries(home.shelves).map(([name, items]) => [name, ids(items)])),
    cards: [...cards.values()],
    ...(home.widgets !== undefined && { widgets: home.widgets }),
  };
}
