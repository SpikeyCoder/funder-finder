import { assertEquals } from "jsr:@std/assert@1";
import { grantKey, importRows, type NewGrant } from "./import_rows.ts";

const grant = (o: Partial<NewGrant> = {}): NewGrant => ({
  project_id: "p", funder_name: "Acme", funder_ein: null, grant_title: null, amount: null, deadline: null, grant_url: null, ...o,
});

/** A tracked_grants table that refuses a batch holding a grant named "Bad", or an EIN it already has. */
function database(saved: NewGrant[] = []) {
  const table = saved.map((g, i) => ({ ...g, id: String(i).padStart(6, "0") }));
  let pages = 0, inserts = 0;
  // deno-lint-ignore no-explicit-any
  const from = (): any => {
    let after = "", project = "";
    const query = {
      select: () => query, order: () => query,
      eq: (_: string, id: string) => (project = id, query),
      gt: (_: string, id: string) => (after = id.startsWith("00000000-") ? "" : id, query),
      limit: (n: number) => (pages++, Promise.resolve({ data: table.filter((g) => g.project_id === project && g.id > after).slice(0, n), error: null })),
      insert: (rows: NewGrant[]) => ({
        select: () => {
          inserts++;
          if (rows.some((r) => r.funder_name === "Bad")) return Promise.resolve({ data: null, error: { code: "22007", message: "x" } });
          if (rows.some((r) => r.funder_ein && table.some((g) => g.funder_ein === r.funder_ein))) return Promise.resolve({ data: null, error: { code: "23505", message: "x" } });
          const added = rows.map((r, i) => ({ ...r, id: String(table.length + i).padStart(6, "0") }));
          table.push(...added);
          return Promise.resolve({ data: added, error: null });
        },
      }),
    };
    return query;
  };
  // deno-lint-ignore no-explicit-any
  return { client: { from } as any, table, counts: () => ({ pages, inserts }) };
}

Deno.test("importing the same rows again adds nothing", async () => {
  const db = database();
  const rows = [grant({ grant_title: "Youth", amount: 5000 }), grant({ grant_title: "Arts" }), grant({ grant_title: " youth ", funder_name: "ACME", amount: 5000 })];
  const first = await importRows(db.client, "p", rows);
  assertEquals([first.imported.length, first.skipped, first.errors], [2, 1, []]);
  const again = await importRows(db.client, "p", rows);
  assertEquals([again.imported.length, again.skipped, db.table.length], [0, 3, 2]);
});

Deno.test("a repeat is found past the first page, and another project's grants don't count", async () => {
  const many = Array.from({ length: 2500 }, (_, i) => grant({ grant_title: `G${i}` }));
  const db = database([...many, grant({ project_id: "other", grant_title: "New" })]);
  const { imported, skipped } = await importRows(db.client, "p", [grant({ grant_title: "G2499" }), grant({ grant_title: "New" })]);
  assertEquals([imported.length, skipped, db.counts()], [1, 1, { pages: 3, inserts: 1 }]);
});

Deno.test("one bad row doesn't stop the others, and a funder already tracked is skipped", async () => {
  const db = database([grant({ funder_ein: "123456789" })]);
  const { imported, skipped, errors } = await importRows(db.client, "p", [
    grant({ grant_title: "Youth" }), grant({ funder_name: "Bad" }), grant({ funder_name: "Same", funder_ein: "123456789" }), grant({ grant_title: "Arts" }),
  ]);
  assertEquals([imported.length, skipped, errors], [2, 1, [{ row: 2, error: "Could not import this row" }]]);
});

Deno.test("a grant is still known after its deadline was looked up, or its link typed another way", async () => {
  const db = database([
    grant({ grant_title: "Filled", deadline: "2026-05-01", previous_deadline: null, grant_url: "https://Acme.org/apply" }),
    grant({ grant_title: "Moved", deadline: "2026-05-01", previous_deadline: "2026-04-01", grant_url: "see website" }),
  ]);
  const { imported, skipped } = await importRows(db.client, "p", [
    grant({ grant_title: "Filled", grant_url: "acme.org/apply/" }),
    grant({ grant_title: "Moved", deadline: "2026-04-01" }),
    grant({ grant_title: "Moved", deadline: "2027-04-01" }),
  ]);
  assertEquals([imported.map((g) => g.deadline), skipped], [["2027-04-01"], 2]);
});

Deno.test("a grant is still known after the lookup added its link, but not when a person did", async () => {
  const link = { grant_url: "https://acme.org/apply" };
  const db = database([
    grant({ grant_title: "Looked up", ...link, deadline: "2026-05-01", deadline_last_checked: "2026-01-01T00:00:00Z" }),
    grant({ grant_title: "Typed", ...link, deadline_last_checked: null }),
  ]);
  const { imported } = await importRows(db.client, "p", [
    grant({ grant_title: "Looked up" }), grant({ grant_title: "Looked up", ...link }),
    grant({ grant_title: "Looked up", grant_url: "https://acme.org/other" }), grant({ grant_title: "Typed" }),
  ]);
  assertEquals(imported.map((g) => [g.grant_title, g.grant_url]), [["Looked up", "https://acme.org/other"], ["Typed", null]]);
});

Deno.test("a row without a deadline repeats one with a deadline, in the same batch or a later one", async () => {
  const dated = grant({ deadline: "2026-06-15" });
  assertEquals((await importRows(database().client, "p", [dated, grant()])).skipped, 1);
  assertEquals((await importRows(database([dated]).client, "p", [grant()])).skipped, 1);
});

Deno.test("grants that differ in amount, deadline or link are different grants", () => {
  const keys = [grant(), grant({ amount: 0 }), grant({ amount: 5 }), grant({ deadline: "2026-01-01" }), grant({ grant_url: "https://a.org" })].map(grantKey);
  assertEquals(new Set(keys).size, 5);
});
