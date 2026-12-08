type Box = { x: number; y: number; w: number; h: number };
export function extractedTablePosition(
  settings: Record<string, any>,
  tables: unknown[],
): Box {
  const raw = [
    { x: 0, y: 0, w: 2924, h: 892 },
    ...tables,
    ...(Array.isArray(settings.worldImages) ? settings.worldImages : []),
    ...Object.values(settings.worldPages?.layouts ?? {}).flatMap((page: any) =>
      Object.values(page),
    ),
    ...(settings.worldPages?.groups ?? []),
  ];
  const occupied = raw.filter(
    (v): v is Box =>
      !!v &&
      typeof v === "object" &&
      ["x", "y", "w", "h"].every(
        (k) =>
          typeof (v as any)[k] === "number" && Number.isFinite((v as any)[k]),
      ),
  );
  for (let row = 0; row < 1000; row++)
    for (let col = 0; col < 4; col++) {
      const b = { x: 28 + col * 644, y: 916 + row * 524, w: 620, h: 500 };
      if (
        occupied.every(
          (a) =>
            b.x + b.w + 24 <= a.x ||
            a.x + a.w + 24 <= b.x ||
            b.y + b.h + 24 <= a.y ||
            a.y + a.h + 24 <= b.y,
        )
      )
        return b;
    }
  throw Error("Нет свободного места для таблицы");
}
