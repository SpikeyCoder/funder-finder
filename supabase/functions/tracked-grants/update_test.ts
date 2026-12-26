import { assertEquals } from "jsr:@std/assert@1";
import { SignJWT } from "npm:jose@5.9.6";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");
Deno.env.set("JWT_SECRET", "s".repeat(32));

let handler: (req: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => (handler = h);
await import("./index.ts");

const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject("me").setExpirationTime("1h")
  .sign(new TextEncoder().encode("s".repeat(32)));

/** What changing a grant with `body` writes. */
async function update(body: Record<string, unknown>) {
  let written: unknown;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init), at = new URL(req.url).pathname.split("/").pop();
    if (at === "tracked_grants" && req.method === "PATCH") {
      written = await req.json();
      return Response.json({ id: "g" });
    }
    if (at === "tracked_grants") return Response.json({ id: "g", project_id: "p" });
    return Response.json([{ owner_id: "me", permission: "owner" }]);
  };
  try {
    const res = await handler(new Request("http://fn.test", {
      method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ id: "g", ...body }),
    }));
    assertEquals(res.status, 200, await res.text());
    return written;
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test({ name: "a deadline's note is saved with it, and goes when the deadline changes", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const deadline = "2030-01-31", deadline_sync_note = "Letter of inquiry by January 31, 2030";
  assertEquals(await update({ deadline, deadline_sync_note }), { deadline, deadline_sync_note });
  assertEquals(await update({ deadline }), { deadline, deadline_sync_note: null });
  assertEquals(await update({ deadline: null, deadline_sync_note }), { deadline: null, deadline_sync_note: null });
  assertEquals(await update({ notes: "x", deadline_sync_note }), { notes: "x" });
} });
