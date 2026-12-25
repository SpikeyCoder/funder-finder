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

const text = (...parts: string[]) => parts.map((text) => ({ type: "text", text }));
const done = (content: unknown[]) => ({ stop_reason: "end_turn", content });
const UNKNOWN = done(text('```json\n{"url": null, "confidence": "none"}\n```\n\nI cannot determine the official website.'));

/** Looks Silver up, with Claude giving `replies` in turn. */
async function lookUp(...replies: unknown[]) {
  // deno-lint-ignore no-explicit-any
  const asked: any[] = [];
  // deno-lint-ignore no-explicit-any
  let kept: any = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const reply = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (req.url.includes("anthropic.com")) {
      const next = replies[asked.push(await req.json()) - 1];
      return typeof next === "number" ? reply({ error: {} }, next) : reply(next);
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
    return { status: res.status, body: await res.json(), asked, kept };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

test("a funder with an EIN has its website looked up and kept", async () => {
  const { status, body, asked, kept } = await lookUp(done(text('{"url": "https://silver.example", "confidence": "high"}')));
  assertEquals(status, 200);
  assertEquals(body.url, "https://silver.example");
  assertEquals(asked.length, 1);
  assertEquals(asked[0].messages[0].content, "What is the official website for: Silver (NY) (EIN: 06-1532898)");
  assertEquals(kept.website, "https://silver.example");
});

test("a funder Claude doesn't know is searched for, and an answer split by citations is read", async () => {
  const { body, asked, kept } = await lookUp(
    UNKNOWN,
    done([
      ...text("I'll search for it."),
      { type: "server_tool_use", name: "web_search", input: { query: "Silver" } },
      { type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://silver.example" }] },
      ...text("Its site is ", "silver.example.\n", '```json\n{"url": "https://silver.example", ', '"confidence": "medium"}', "\n```\nIt lists the same address."),
    ]),
  );
  assertEquals(asked[1].tools, [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }]);
  assertEquals(body, { url: "https://silver.example", confidence: "medium", source: "web-search" });
  assertEquals(kept.website, "https://silver.example");
});

test("a first answer that is cut off is followed by a search", async () => {
  const { body } = await lookUp(
    { stop_reason: "max_tokens", content: text("Silver is a foundation in") },
    done(text('{"url": "https://silver.example", "confidence": "high"}')),
  );
  assertEquals(body.url, "https://silver.example");
});

test("a funder the search doesn't find is recorded as checked", async () => {
  const limit = { type: "web_search_tool_result", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } };
  for (const reply of [UNKNOWN, done([limit, ...text("I could not find it.")])]) {
    const { status, body, kept } = await lookUp(UNKNOWN, reply);
    assertEquals([status, body.url], [200, null]);
    assertEquals(Object.keys(kept), ["website_last_checked"]);
  }
});

test("a search that fails or is cut off is not recorded", async () => {
  const down = { type: "web_search_tool_result", content: { type: "web_search_tool_result_error", error_code: "unavailable" } };
  const guess = text('{"url": "https://guess.example", "confidence": "low"}');
  for (const reply of [400, done([down, ...UNKNOWN.content]), done([down, ...guess]), { stop_reason: "max_tokens", content: text('Found it. {"url": "https://sil') }]) {
    const { status, kept } = await lookUp(UNKNOWN, reply);
    assertEquals([status, kept], [500, null]);
  }
});

test("only a web address is kept", async () => {
  const { body, kept } = await lookUp(UNKNOWN, done(text('{"url": "silver dot example", "confidence": "high"}')));
  assertEquals(body.url, null);
  assertEquals("website" in kept, false);
  const bare = await lookUp(UNKNOWN, done(text('{"url": "www.silver.example/grants", "confidence": "high"}')));
  assertEquals(bare.kept.website, "https://www.silver.example/grants");
});
