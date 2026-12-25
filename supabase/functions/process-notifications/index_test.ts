import { assertEquals } from "jsr:@std/assert@1";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");
Deno.env.set("CRON_SECRET", "c");
Deno.env.set("MAILGUN_API_KEY", "m");

let handler: (req: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => (handler = h);
await import("./index.ts");

const id = (n: number) => String(n).padStart(5, "0");
const list = <T>(length: number, row: (n: number) => T) => Array.from({ length }, (_, n) => ({ id: id(n), ...row(n) }));

/** The alerts queued for one person's projects; the database returns at most 1,000 rows at once. */
async function alerts(projects: number, matches: number, alreadyAlerted: number, failing = "") {
  // deno-lint-ignore no-explicit-any
  const queued: any[] = [];
  // deno-lint-ignore no-explicit-any
  const tables: Record<string, any[]> = {
    projects: list(projects, (n) => ({ name: `P${n}` })),
    // The last match scores highest
    project_matches: list(matches, (n) => ({ funder_ein: `E${n}`, funder_name: `F${n}`, match_score: 70 + n / 100 })),
    project_match_notifications: list(alreadyAlerted, (n) => ({ funder_ein: `E${n}` })),
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const { pathname, searchParams } = new URL(req.url);
    const table = pathname.split("/").pop()!;
    const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (pathname.includes("/auth/")) return reply({ id: "me", email: "me@a.org" });
    if (req.method === "POST") {
      if (table === "notification_queue") queued.push(await req.json());
      return reply(null, 201);
    }
    if (table === "notification_preferences") return reply(searchParams.has("realtime_matches") ? [{ id: "n", user_id: "me" }] : []);
    const after = searchParams.getAll("id").map((f) => f.replace("gt.", "")).sort().at(-1) ?? "";
    if (table === failing && after) return reply({ message: "x" }, 400);
    return reply((tables[table] ?? []).filter((r) => r.id > after).slice(0, 1000));
  };
  try {
    const res = await handler(new Request("http://fn.test", { method: "POST", headers: { "X-Cron-Secret": "c" }, body: '{"action":"schedule_reminders"}' }));
    await res.body?.cancel();
    return queued.map((q) => q.payload);
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test("new matches are alerted for every project", async () => {
  const sent = await alerts(1200, 1, 0);
  assertEquals([sent.length, sent.at(-1).project_name], [1200, "P1199"]);
});

Deno.test("an alert counts every new match and lists the best", async () => {
  const [alert] = await alerts(1, 2500, 1500);
  assertEquals([alert.new_count, alert.top_matches[0].funder_name], [1000, "F2499"]);
  assertEquals(await alerts(1, 1500, 1500), []);
});

Deno.test("when a list doesn't load in full, no alert is sent from part of it", async () => {
  assertEquals(await alerts(1200, 1, 0, "projects"), []);
  assertEquals(await alerts(1, 1500, 0, "project_matches"), []);
  assertEquals(await alerts(1, 1500, 1200, "project_match_notifications"), []);
});

/** Who is emailed when these are waiting. Every task is gone, so its reminder is out of date. */
async function emailed(waiting: Record<string, unknown>[], off: string[] = [], mailgun = 200) {
  const to: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const { hostname, pathname, searchParams } = new URL(req.url);
    const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (hostname === "api.mailgun.net") {
      to.push(String((await req.formData()).get("to")));
      return reply({}, mailgun);
    }
    if (req.method === "PATCH") return reply([{ id: "claimed" }]);
    const after = searchParams.getAll("id").map((f) => f.replace("gt.", "")).sort().at(-1) ?? "";
    const rows = pathname.endsWith("/notification_queue") ? waiting
      : pathname.endsWith("/notification_preferences") ? off.map((user_id) => ({ id: user_id, user_id })) : [];
    return reply(rows.filter((r) => String(r.id) > after).slice(0, Number(searchParams.get("limit") ?? 1000)));
  };
  try {
    const res = await handler(new Request("http://fn.test", { method: "POST", headers: { "X-Cron-Secret": "c" }, body: "{}" }));
    return { to, status: res.status, ...await res.json() };
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test("emails that are not sent don't hold up the others, and the longest waiting go first", async () => {
  const now = Date.now();
  const at = (n: number) => new Date(now - n).toISOString();
  const waiting = list(1200, (n) => n < 1050
    ? { type: "task_reminder", user_id: "me", email: "gone@a.org", payload: { task_id: "t" }, scheduled_for: at(5000), retry_count: 0 }
    // The last one added has waited longest
    : { type: "new_match", user_id: `u${n}`, email: `${n}@a.org`, payload: { new_count: 1 }, scheduled_for: at(n), retry_count: 0 });
  const got = await emailed(waiting, ["u1198"]);
  assertEquals([got.to.length, got.notifications_processed], [100, 100]);
  assertEquals([got.to[0], got.to[1], got.to[99]], ["1199@a.org", "1197@a.org", "1099@a.org"]);
  // Those Mailgun refuses count too
  const { error } = console;
  console.error = () => {};
  const refused = await emailed(waiting, [], 500).finally(() => console.error = error);
  assertEquals([refused.to.length, refused.notifications_processed], [100, 0]);
});
