/** The most rows the database returns at once. */
export const PAGE = 1000;

/** Every row of a query, a page at a time by id, so a row added or removed meanwhile can't shift the others. */
export async function allRows<T extends { id: string }>(page: (after: string | null) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<{ data: T[]; error: unknown }> {
  const rows: T[] = [];
  while (true) {
    const { data, error } = await page(rows.at(-1)?.id ?? null);
    if (error) return { data: [], error };
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) return { data: rows, error: null };
  }
}
