/** The most rows the database returns at once. */
const PAGE = 1000;

/**
 * Every row of a query that selects id, or an error. It reads a page at a time
 * by id, so a row added or removed meanwhile can't shift the others.
 */
// deno-lint-ignore no-explicit-any
export async function allRows(query: any): Promise<{ data: any[]; error: unknown }> {
  const byId = query.order("id").limit(PAGE);
  // deno-lint-ignore no-explicit-any
  const rows: any[] = [];
  while (true) {
    const { data, error } = await (rows.length ? byId.gt("id", rows[rows.length - 1].id) : byId);
    if (error) return { data: [], error };
    for (const row of data) rows.push(row);
    if (data.length < PAGE) return { data: rows, error: null };
  }
}

/** Newest first, by a column that holds a time. */
export const newestFirst = (column: string) =>
  // deno-lint-ignore no-explicit-any
  (a: any, b: any) => Date.parse(b[column]) - Date.parse(a[column]);

/** Soonest due first, and those without a date last. */
export const soonestDue = (a: { due_date: string | null }, b: { due_date: string | null }) =>
  (a.due_date ?? "9999-12-31").localeCompare(b.due_date ?? "9999-12-31");
