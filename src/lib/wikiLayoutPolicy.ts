export function wikiLayoutBroken(
  width: number,
  display: string,
  columns: string,
): boolean {
  return (
    width >= 1000 &&
    (display !== "grid" || columns.trim().split(/\s+/).length < 2)
  );
}
