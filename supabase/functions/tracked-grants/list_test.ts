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

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
/** Grants with ids `from` up to `to`; a higher id was added later. */
const grants = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => ({ id: id(from + i), funder_name: `F${from + i}`, added_at: new Date(1e12 + (from + i) * 1000).toISOString() }));

/** Asks for a project's grants from a database that returns at most 1,000 at once; `then` runs after each page. */
async function list(saved: ReturnType<typeof grants>, { query = "", failFrom = Infinity, then = () => {} } = {}) {
  let pages = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);
    const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (url.pathname.endsWith("/rpc/project_permission")) return reply([{ owner_id: "o", permission: "owner" }]);
    if (++pages >= failFrom) return reply({ message: "x" }, 500);
    assertEquals([url.searchParams.get("order"), url.searchParams.get("user_id"), url.searchParams.get("project_id")], ["id.asc", "eq.o", "eq.p"]);
    const after = url.searchParams.getAll("id").map((f) => f.replace("gt.", ""));
    const page = saved.filter((g) => after.every((a) => g.id > a)).sort((a, b) => a.id < b.id ? -1 : 1).slice(0, Math.min(Number(url.searchParams.get("limit")), 1000));
    const response = reply(page);
    then();
    return response;
  };
  try {
    const res = await handler(new Request(`http://fn.test?project_id=p${query}`, { headers: { Authorization: `Bearer ${token}` } }));
    const text = await res.text();
    return { status: res.status, text, pages };
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test("a project's list has every grant once, newest first, whatever their number", async () => {
  for (const total of [0, 51, 1000, 2500]) {
    const saved = grants(0, total);
    const { status, text } = await list(saved);
    const body = JSON.parse(text);
    assertEquals([status, body.total, body.grants], [200, total, saved.toReversed()]);
  }
  assertEquals((await list(grants(0, 2500))).pages, 3);
});

Deno.test("so does its export", async () => {
  assertEquals((await list(grants(0, 2500), { query: "&export=true" })).text.split("\n").length, 2501);
  const [grant] = grants(0, 1);
  const { text } = await list([{ ...grant, funder_name: 'The "A" Fund', notes: "=1+1", source: "a,b" } as typeof grant], { query: "&export=true" });
  assertEquals(text.split("\n")[1], `"The ""A"" Fund","","",,,"'=1+1","","a,b",${grant.added_at},`);
});

Deno.test("a grant added or removed meanwhile doesn't lose or repeat another", async () => {
  const saved = grants(10, 2510);
  let next = 0;
  const { text } = await list(saved, { then: () => { saved.push(...grants(next, ++next)); saved.shift(); } });
  const ids: string[] = JSON.parse(text).grants.map((g: { id: string }) => g.id);
  assertEquals([ids.length, new Set(ids).size], [2500, 2500]);
});

Deno.test("a page that fails is an error, not a short list", async () => {
  assertEquals((await list(grants(0, 2500), { failFrom: 2 })).status, 500);
  assertEquals((await list(grants(0, 2500), { failFrom: 2, query: "&export=true" })).status, 500);
});
