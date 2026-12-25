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

/** Adds a grant whose funder's page gives `found`; returns what is then saved on it. */
async function add(found: Record<string, unknown>) {
  // deno-lint-ignore no-explicit-any
  const saved: any[] = [];
  let askedAs: string | null = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init), url = new URL(req.url);
    if (url.pathname.endsWith("/fetch-grant-deadline")) {
      askedAs = req.headers.get("authorization");
      return Response.json(found);
    }
    if (url.pathname.endsWith("/rpc/project_permission")) return Response.json([{ owner_id: "me", permission: "owner" }]);
    if (url.pathname.endsWith("/tracked_grants") && req.method === "PATCH") {
      saved.push({ ...await req.json(), only: url.searchParams.get("deadline") });
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/tracked_grants") && req.method === "POST") return Response.json({ id: "g", funder_ein: "1", funder_name: "F", grant_url: null }, { status: 201 });
    if (url.pathname.endsWith("/tracked_grants")) return Response.json([]);
    if (url.pathname.endsWith("/funders")) return Response.json({ website: "https://f.test" });
    return Response.json({ id: "s", slug: "researching" });
  };
  try {
    const res = await handler(new Request("http://fn.test", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ project_id: "p", funder_ein: "1", funder_name: "F" }),
    }));
    assertEquals(res.status, 201, await res.text());
    for (let i = 0; i < 100 && !saved.length; i++) await new Promise((r) => setTimeout(r, 5));
    return { saved, askedAs };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

test("an added grant gets a deadline the lookup is sure of, unless one was typed meanwhile", async () => {
  const { saved: [saved], askedAs } = await add({ deadline: "2030-01-31", confidence: "high", sure: true });
  assertEquals([saved.deadline, saved.grant_url, saved.only], ["2030-01-31", "https://f.test", "is.null"]);
  assertEquals(askedAs, `Bearer ${token}`);
});

test("one it isn't sure of is not saved, only the page it came from", async () => {
  const { saved: [saved] } = await add({ deadline: "2030-01-31", confidence: "medium", sure: false });
  assertEquals(["deadline" in saved, "deadline_source" in saved, saved.grant_url], [false, false, "https://f.test"]);
});
