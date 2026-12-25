import { assertEquals } from "jsr:@std/assert@1";
import { SignJWT } from "npm:jose@5.9.6";
import { filterGrants, parseFilters, type ReportGrant, summarise, toCsv } from "./report.ts";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");
Deno.env.set("JWT_SECRET", "s".repeat(32));

type Handler = (req: Request) => Promise<Response>;
let handler: Handler;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: Handler) => (handler = h);
await import("../reports-portfolio/index.ts");
const report = handler!;
await import("../generate-report/index.ts");
const exportReport = handler!;

const ORDER = ["researching", "loi_submitted", "under_review", "awarded", "declined"];
const grant = (id: string, slug: string, project: string, added: string, amount: number | null, awarded: number | null = null): ReportGrant => ({
  id, project_id: project, amount, awarded_amount: awarded, added_at: `${added}T12:00:00+00:00`,
  pipeline_statuses: { name: slug.toUpperCase(), slug, color: "#000", sort_order: ORDER.indexOf(slug) },
  projects: { name: `Project ${project}` }, funder_name: `Funder ${id}`, grant_title: null, deadline: null, source: "manual",
});
const grants = [
  grant("won", "awarded", "a", "2026-11-05", 50000, 40000),
  grant("lost", "declined", "a", "2026-08-01", 10000),
  grant("review", "under_review", "b", "2026-12-02", 30000),
  grant("old", "researching", "b", "2025-12-31", 5000),
];
const NOW = new Date("2026-12-24T00:00:00Z");
const ids = (query: string) => {
  const params = new URLSearchParams(query);
  return filterGrants(grants, parseFilters((n) => params.get(n))!, NOW).map((g) => g.id);
};

Deno.test("each filter narrows the grants, and they combine", () => {
  assertEquals(ids(""), ["won", "lost", "review", "old"]);
  assertEquals(ids("period=year"), ["won", "lost", "review"]);
  assertEquals(ids("period=quarter"), ["won", "review"]);
  assertEquals(ids("period=month"), ["review"]);
  assertEquals(ids("project_ids=b"), ["review", "old"]);
  assertEquals(ids("statuses=awarded,declined"), ["won", "lost"]);
  assertEquals(ids("period=quarter&project_ids=a&statuses=awarded"), ["won"]);
  assertEquals(parseFilters(() => "decade"), null);
});

Deno.test("the totals count declined grants, asks still pending and when each grant was added", () => {
  const { kpis, byProject, timeline } = summarise(grants);
  assertEquals(kpis, { total_grants: 4, proposals_submitted: 3, win_rate: 50, total_awarded: 40000, pending_ask: 30000, avg_grant_size: 40000 });
  assertEquals(byProject.map((p) => [p.name, p.awarded, p.pending]), [["Project a", 40000, 0], ["Project b", 0, 30000]]);
  assertEquals(timeline, [
    { quarter: "Q4 2025", submitted: 0, awarded: 0 },
    { quarter: "Q3 2026", submitted: 1, awarded: 0 },
    { quarter: "Q4 2026", submitted: 2, awarded: 1 },
  ]);
  assertEquals(summarise([]).kpis.win_rate, null);
});

Deno.test("the CSV escapes quotes and formulas", () => {
  const row = toCsv([{ ...grants[0], funder_name: 'The "A" Fund', grant_title: "=1+1" }]).split("\n")[1];
  assertEquals(row, `"Project a","The ""A"" Fund","'=1+1","AWARDED",40000,,"manual",2026-11-05`);
});

const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject("me").setExpirationTime("1h")
  .sign(new TextEncoder().encode("s".repeat(32)));

/** Calls a function with a database that holds `grants`; also returns the grant query. */
async function call(fn: Handler, url: string, init: RequestInit = {}, dbStatus = 200) {
  let query = new URLSearchParams();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, i) => {
    const { pathname, searchParams } = new URL(new Request(input, i).url);
    const isGrants = pathname.endsWith("/tracked_grants");
    if (isGrants) query = searchParams;
    const rows = isGrants ? grants : [
      { tracked_grant_id: "won", status: "approved", due_date: null },
      { tracked_grant_id: "a teammate's", status: "upcoming", due_date: "2020-01-01" },
    ];
    return Promise.resolve(new Response(JSON.stringify(dbStatus === 200 ? rows : { message: "no such column" }), { status: dbStatus, headers: { "Content-Type": "application/json" } }));
  };
  try {
    const res = await fn(new Request(url, { ...init, headers: { Authorization: `Bearer ${token}` } }));
    return { status: res.status, body: await res.text(), query };
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test("the report is the caller's own, filtered, with every filter still offered", async () => {
  const { body, query } = await call(report, "http://fn.test/?project_ids=a&statuses=awarded");
  const data = JSON.parse(body);
  assertEquals(query.get("user_id"), "eq.me");
  assertEquals(data.kpis.total_grants, 1);
  assertEquals(data.compliance, { total: 1, compliant: 1, upcoming: 0, overdue: 0 });
  assertEquals(data.filters.projects, [{ id: "a", name: "Project a" }, { id: "b", name: "Project b" }]);
  assertEquals(data.filters.statuses.map((s: { slug: string }) => s.slug), ["researching", "under_review", "awarded", "declined"]);
  const every = JSON.parse((await call(report, "http://fn.test/")).body);
  assertEquals(every.compliance.total, 2);
  // The project with the oldest grant first, not the newest
  const { byProject } = JSON.parse((await call(report, "http://fn.test/?statuses=awarded,researching")).body);
  assertEquals(byProject.map((p: { id: string }) => p.id), ["b", "a"]);
});

Deno.test("the export holds the same grants, and a failed query is an error rather than an empty file", async () => {
  const init = { method: "POST", body: JSON.stringify({ format: "csv", project_ids: "a", statuses: "awarded" }) };
  const { body, query } = await call(exportReport, "http://fn.test/", init);
  assertEquals(query.get("user_id"), "eq.me");
  assertEquals(body.split("\n").length, 2);
  assertEquals((await call(exportReport, "http://fn.test/", init, 400)).status, 500);
  assertEquals((await call(report, "http://fn.test/", {}, 400)).status, 500);
  assertEquals((await call(report, "http://fn.test/?period=decade")).status, 400);
});
