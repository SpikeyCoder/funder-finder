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

/** The win rate of a portfolio with one grant in each of these statuses. */
async function winRate(...slugs: string[]) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(new Response(JSON.stringify(slugs.map((slug, i) => ({ id: String(i), pipeline_statuses: { slug } }))), { headers: { "Content-Type": "application/json" } }));
  try {
    const res = await handler(new Request("http://fn.test/", { headers: { Authorization: `Bearer ${token}` } }));
    return (await res.json()).metrics.win_rate;
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test("the win rate counts declined grants, and waits for a decision", async () => {
  assertEquals(await winRate("awarded", "declined", "declined", "declined", "under_review"), 25);
  assertEquals(await winRate("declined"), 0);
  assertEquals(await winRate("under_review"), null);
});
