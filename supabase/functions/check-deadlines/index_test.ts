import { assertEquals } from "jsr:@std/assert@1";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");
Deno.env.set("CRON_SECRET", "c");

let handler: (req: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => (handler = h);
await import("./index.ts");

Deno.test("only people who were never on the project are reminded by address", async () => {
  const task = { user_id: "o", project_id: "p", due_date: new Date(Date.now() + 86400000).toISOString().slice(0, 10), assignee_user_id: null, assignee_was_teammate: false };
  const tasks = [
    { ...task, id: "1", assignee_email: "outside@a.org" },
    { ...task, id: "2", assignee_email: "teammate@a.org", assignee_user_id: "t" },
    { ...task, id: "3", assignee_email: "left@a.org", assignee_was_teammate: true },
  ];
  // deno-lint-ignore no-explicit-any
  const queued: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const { pathname, searchParams } = new URL(req.url);
    const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Content-Range": "*/0" } });
    if (req.method === "POST") {
      queued.push(await req.json());
      return reply(null, 201);
    }
    if (!pathname.endsWith("/tasks")) return reply([]);
    return reply(tasks.filter((t) =>
      (searchParams.get("assignee_user_id") !== "is.null" || t.assignee_user_id === null) &&
      (searchParams.get("assignee_was_teammate") !== "eq.false" || !t.assignee_was_teammate)));
  };
  try {
    const res = await handler(new Request("http://fn.test", { method: "POST", headers: { "X-Cron-Secret": "c" } }));
    assertEquals((await res.json()).external_assignee_reminders, 1);
    assertEquals(queued.map((q) => [q.email, q.user_id, q.payload.task_title]), [["outside@a.org", null, "A FunderMatch user assigned you a task"]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
