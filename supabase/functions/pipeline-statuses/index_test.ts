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

Deno.test("an account without statuses gets the ones sign-up gives", async () => {
  // deno-lint-ignore no-explicit-any
  let added: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.method === "POST") added = await req.json();
    return new Response("[]", { headers: { "Content-Type": "application/json" } });
  };
  try {
    const res = await handler(new Request("http://fn.test/", { headers: { Authorization: `Bearer ${token}` } }));
    await res.body?.cancel();
  } finally {
    globalThis.fetch = realFetch;
  }
  // As handle_new_user_pipeline adds them
  assertEquals(added.map((s) => s.slug), ["researching", "prospecting", "planned", "loi_submitted", "application_submitted", "under_review", "awarded", "declined"]);
  assertEquals(added.map((s) => s.sort_order), [0, 1, 2, 3, 4, 5, 6, 7]);
  assertEquals(added.filter((s) => s.is_terminal).map((s) => s.slug), ["awarded", "declined"]);
});
