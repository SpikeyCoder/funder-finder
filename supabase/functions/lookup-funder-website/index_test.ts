import { assertEquals } from "jsr:@std/assert@1";
import { SignJWT } from "npm:jose@5.9.6";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");
Deno.env.set("JWT_SECRET", "s".repeat(32));
Deno.env.set("ANTHROPIC_API_KEY", "a");

let handler: (req: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => (handler = h);
await import("./index.ts");

const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject("me").setExpirationTime("1h")
  .sign(new TextEncoder().encode("s".repeat(32)));

Deno.test({ name: "a funder with an EIN has its website looked up and kept", sanitizeOps: false, sanitizeResources: false }, async () => {
  let asked = "";
  // deno-lint-ignore no-explicit-any
  let kept: any = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const reply = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
    if (req.url.includes("anthropic.com")) {
      asked = (await req.json()).messages[0].content;
      return reply({ content: [{ type: "text", text: '{"url": "https://silver.example", "confidence": "high"}' }] });
    }
    if (req.url.includes("/check_rate_limit")) return reply([{ allowed: true, count: 1 }]);
    if (req.method === "PATCH") {
      kept = await req.json();
      return new Response(null, { status: 204 });
    }
    return reply([{ foundation_ein: "061532898", name: "Silver", city: null, state: "NY", website: null, website_last_checked: null }]);
  };
  try {
    const res = await handler(new Request("http://fn.test", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ funder_ein: "061532898" }),
    }));
    assertEquals(res.status, 200);
    assertEquals((await res.json()).url, "https://silver.example");
    assertEquals(asked, "What is the official website for: Silver (NY) (EIN: 06-1532898)");
    assertEquals(kept.website, "https://silver.example");
  } finally {
    globalThis.fetch = realFetch;
  }
});
