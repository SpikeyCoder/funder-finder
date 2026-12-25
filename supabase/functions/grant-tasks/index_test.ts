import { assertEquals } from "jsr:@std/assert@1";
import { SignJWT } from "npm:jose@5.9.6";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");
Deno.env.set("SUPABASE_ANON_KEY", "anon");
Deno.env.set("JWT_SECRET", "s".repeat(32));

let handler: (req: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => (handler = h);
await import("./index.ts");

const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject("me").setExpirationTime("1h")
  .sign(new TextEncoder().encode("s".repeat(32)));

Deno.test("a task notes who gave it to its address", async () => {
  // deno-lint-ignore no-explicit-any
  const saved = async (method: string, body: any, existing: any = null) => {
    // deno-lint-ignore no-explicit-any
    let sent: any;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.url.includes("/rpc/project_permission")) return Response.json([{ owner_id: "o", permission: "edit" }]);
      if (req.url.includes("/rpc/")) return Response.json(null);
      if (req.method === "GET") return Response.json(req.url.includes("/tasks") ? existing : { project_id: "p" });
      sent = await req.json();
      return Response.json({ id: "t", assignee_user_id: null });
    };
    try {
      const res = await handler(new Request("http://fn.test", { method, headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
      await res.body?.cancel();
      return sent.assigned_by;
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const add = { tracked_grant_id: "g", title: "T" };
  assertEquals([await saved("POST", { ...add, assignee_email: "a@b.org" }), await saved("POST", add)], ["me", null]);
  const task = { project_id: "p", assignee_user_id: null, assignee_email: "a@b.org", assigned_by: "o" };
  const edit = (body: unknown, was = task) => saved("PUT", { id: "t", ...body as object }, was);
  assertEquals(await edit({ assignee_email: "new@b.org" }), "me");
  assertEquals(await edit({ assignee_email: "A@b.org" }), "o");
  assertEquals(await edit({ assignee_email: "a@b.org" }, { ...task, assigned_by: null as unknown as string }), "me");
  assertEquals(await edit({ assignee_email: null }), null);
  assertEquals(await edit({ title: "New" }), undefined);
});
