import { assertEquals } from "jsr:@std/assert@1";
import { SignJWT } from "npm:jose@5.9.6";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");
Deno.env.set("SUPABASE_ANON_KEY", "anon");
Deno.env.set("JWT_SECRET", "s".repeat(32));

const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject("me").setExpirationTime("1h")
  .sign(new TextEncoder().encode("s".repeat(32)));

const TOTAL = 2500;
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
/** When row n was added: out of step with the ids, F1071 first and F1428 last. */
const time = (n: number) => new Date(1e12 + ((n * 7 + 3) % TOTAL) * 1000).toISOString();
/** Rows due sooner have a higher id; the first has no date, and the second is overdue. */
const row = (n: number) => ({
  id: id(n), project_id: "p", funder_name: `F${n}`, title: `T${n}`, status: "upcoming", deadline: "2030-01-01", due_date: n ? new Date(4e12 - n * 864e5).toISOString().slice(0, 10) : null, is_overdue: n === 1,
  notes: "note", grant_url: "https://a.org", added_at: time(n), updated_at: time(n), pipeline_statuses: { name: "Applied", slug: "applied" },
});

// deno-lint-ignore no-explicit-any
let handler: any;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: unknown) => (handler = h);
await import("../portfolio/index.ts");
const portfolio = handler;
await import("../reports-portfolio/index.ts");
const report = handler;
await import("../generate-report/index.ts");
const exportReport = handler;
await import("../share-link/index.ts");
const share = handler;
await import("../calendar-feed/index.ts");
const calendar = handler;
await import("../grant-tasks/index.ts");
const tasks = handler;
await import("../compliance/index.ts");
const compliance = handler;
await import("../tracked-grants/index.ts");
const tracker = handler;

/** Calls a function; its lists hold 2,500 rows, of which the database returns at most 1,000 at once. */
async function call(fn: typeof handler, url: string, init: RequestInit = {}, failing = "", owner = fn === share ? "eq.p" : "eq.me") {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, i) => {
    const request = new Request(input, i);
    const { pathname, searchParams } = new URL(request.url);
    const reply = (data: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));
    const table = pathname.split("/").pop()!;
    if (table === "shareable_links") return reply({ id: "l", project_id: "p", scope: "tracker", view_count: 0, projects: { id: "p" } });
    if (table === "project_permission") return reply([{ owner_id: "o", permission: "owner" }]);
    if (table === "tracked_grants" && searchParams.has("id") && searchParams.get("id")!.startsWith("eq.")) return reply({ id: "g", project_id: "p" });
    if (table === "calendar_feeds") return reply({ id: "f", user_id: "me", include_tasks: true });
    if (!["tracked_grants", "tasks", "compliance_requirements"].includes(table)) return reply(null);
    if (fn === report && table === "compliance_requirements") assertEquals(request.headers.get("apikey"), "anon"); // read as the person asking
    const after = searchParams.getAll("id").map((f) => f.replace("gt.", "")).sort().at(-1) ?? "";
    if (table === failing && after) return reply({ message: "x" }, 500);
    const owned = ["user_id", "project_id", "tracked_grant_id", "or"].filter((f) => searchParams.has(f)).map((f) => searchParams.get(f)).join();
    assertEquals(searchParams.get("order"), "id.asc");
    assertEquals(owned, owner);
    const limit = Math.min(Number(searchParams.get("limit")), 1000);
    return reply(Array.from({ length: TOTAL }, (_, n) => row(n)).filter((r) => r.id > after && (r.due_date || !searchParams.has("due_date"))).slice(0, limit));
  };
  try {
    const res = await fn(new Request(url, { ...init, headers: { Authorization: `Bearer ${token}` } }));
    return { status: res.status, body: await res.text() };
  } finally {
    globalThis.fetch = realFetch;
  }
}
const EXPORT = { method: "POST", body: JSON.stringify({ format: "csv" }) };

Deno.test("the portfolio has every grant, latest change first", async () => {
  const data = JSON.parse((await call(portfolio, "http://fn.test/")).body);
  assertEquals([data.metrics.total_tracked, data.grants.length], [TOTAL, TOTAL]);
  assertEquals([data.grants[0].funder_name, data.grants[0].notes, data.grants[0].grant_url], ["F1428", "note", "https://a.org"]);
});

Deno.test("a report and its export cover every grant and requirement", async () => {
  const data = JSON.parse((await call(report, "http://fn.test/")).body);
  assertEquals([data.kpis.total_grants, data.compliance.total], [TOTAL, TOTAL]);
  const lines = (await call(exportReport, "http://fn.test/", EXPORT)).body.split("\n");
  assertEquals([lines.length, lines[1].includes('"F1428"')], [TOTAL + 1, true]);
});

Deno.test("a shared page lists every grant, oldest first, without when it was added", async () => {
  const { grants } = JSON.parse((await call(share, "http://fn.test/?token=t")).body);
  assertEquals([grants.length, grants[0].funder_name, "added_at" in grants[0]], [TOTAL, "F1071", false]);
});

Deno.test("a calendar has every grant, task and report with a date", async () => {
  const { body } = await call(calendar, "http://fn.test/?token=t");
  assertEquals(["grant-", "task-", "compliance-"].map((kind) => body.split(`UID:${kind}`).length - 1), [TOTAL, TOTAL - 1, TOTAL - 1]);
});

const MINE = "(user_id.eq.me,assignee_user_id.eq.me)";

Deno.test("My tasks has every task, soonest due first", async () => {
  const groups = JSON.parse((await call(tasks, "http://fn.test/?my_tasks=true", {}, "", MINE)).body);
  assertEquals([groups.overdue.length, groups.no_date.length, groups.today.length + groups.this_week.length + groups.later.length], [1, 1, TOTAL - 1]);
  assertEquals([groups.later[0].title, groups.later.at(-1).title], ["T2499", "T1"]);
});

Deno.test("a grant has every task and requirement, soonest due first and undated last", async () => {
  const titles = async (...args: Parameters<typeof call>) => {
    const body = JSON.parse((await call(...args)).body);
    const rows = body.tasks ?? body;
    return [rows.length, rows[0].title, rows[1].title, rows.at(-1).title];
  };
  // Overdue tasks lead
  assertEquals(await titles(tasks, "http://fn.test/?grant_id=g", {}, "", "eq.g"), [TOTAL, "T1", "T2499", "T0"]);
  assertEquals(await titles(tracker, "http://fn.test/?grant_id=g", {}, "", "eq.g"), [TOTAL, "T2499", "T2498", "T0"]);
  assertEquals(await titles(compliance, "http://fn.test/?grant_id=g", {}, "", "eq.me,eq.g"), [TOTAL, "T2499", "T2498", "T0"]);
});

Deno.test("when a later page fails, each says so rather than leaving rows out", async () => {
  const status = async (...args: Parameters<typeof call>) => (await call(...args)).status;
  assertEquals(await status(portfolio, "http://fn.test/", {}, "tracked_grants"), 500);
  assertEquals(await status(report, "http://fn.test/", {}, "tracked_grants"), 500);
  assertEquals(await status(report, "http://fn.test/", {}, "compliance_requirements"), 500);
  assertEquals(await status(exportReport, "http://fn.test/", EXPORT, "tracked_grants"), 500);
  assertEquals(await status(share, "http://fn.test/?token=t", {}, "tracked_grants"), 500);
  assertEquals(await status(tasks, "http://fn.test/?my_tasks=true", {}, "tasks", MINE), 500);
  assertEquals(await status(tasks, "http://fn.test/?grant_id=g", {}, "tasks", "eq.g"), 500);
  assertEquals(await status(tracker, "http://fn.test/?grant_id=g", {}, "tasks", "eq.g"), 500);
  assertEquals(await status(compliance, "http://fn.test/", {}, "compliance_requirements"), 500);
  for (const table of ["tracked_grants", "tasks", "compliance_requirements"]) {
    assertEquals(await status(calendar, "http://fn.test/?token=t", {}, table), 503);
  }
});
