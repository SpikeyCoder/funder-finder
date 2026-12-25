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

/** Calls the function with a database where the caller has `permission`; also returns what was saved. */
async function call(method: string, body: unknown, permission: string | null = null, grants = [{ project_id: "p" }]) {
  // deno-lint-ignore no-explicit-any
  let saved: any = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const reply = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
    if (req.url.includes("/rpc/project_permission")) return reply([{ owner_id: "o", permission }]);
    if (req.url.includes("/tracked_grants")) return reply(grants);
    if (req.method !== "GET") saved = await req.json();
    return reply({ id: "r", project_id: "p" });
  };
  try {
    const res = await handler(new Request("http://fn.test", { method, headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    await res.body?.cancel();
    return { status: res.status, saved };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const requirement = { tracked_grant_id: "g", project_id: "other", user_id: "them", title: "Report", completed_at: "2020-01-01" };

Deno.test("whoever can edit the grant's project can add a requirement to it", async () => {
  for (const permission of ["owner", "edit"]) {
    assertEquals(await call("POST", requirement, permission), {
      status: 201,
      saved: { tracked_grant_id: "g", title: "Report", project_id: "p", user_id: "me" },
    });
  }
});

Deno.test("nobody else can", async () => {
  assertEquals(await call("POST", requirement, "view"), { status: 403, saved: null });
  assertEquals(await call("POST", requirement, null), { status: 404, saved: null });
  assertEquals(await call("POST", requirement, "owner", []), { status: 404, saved: null });
  assertEquals(await call("POST", { title: "Report" }, "owner"), { status: 400, saved: null });
});

Deno.test("an edit leaves a requirement on its grant", async () => {
  const { status, saved } = await call("PUT", { ...requirement, id: "r", status: "submitted" }, "edit");
  assertEquals(status, 200);
  assertEquals(Object.keys(saved).sort(), ["completed_at", "status", "title", "updated_at"]);
});

Deno.test("a requirement that couldn't be removed is reported", async () => {
  const removal = async (status: number) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const { url, method } = new Request(input, init);
      const found = url.includes("/rpc/") ? [{ owner_id: "me", permission: "owner" }] : { project_id: "p" };
      if (method !== "DELETE") return Promise.resolve(Response.json(found));
      return Promise.resolve(new Response(status === 204 ? null : '{"message":"x"}', { status }));
    };
    try {
      const res = await handler(new Request("http://fn.test/?id=r", { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }));
      await res.body?.cancel();
      return res.status;
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  assertEquals([await removal(204), await removal(500)], [200, 500]);
});

Deno.test("a requirement is changed and removed by who can edit its project, as a task is", async () => {
  const change = async (permission: string | null, own = true) => {
    const sent: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const { url, method } = new Request(input, init);
      if (url.includes("/rpc/project_permission")) return Promise.resolve(Response.json([{ owner_id: "o", permission }]));
      if (method === "GET") return Promise.resolve(Response.json(own && url.includes("user_id=eq.me") ? [{ project_id: "p" }] : []));
      sent.push(method);
      return Promise.resolve(Response.json({ id: "r" }));
    };
    const headers = { Authorization: `Bearer ${token}` };
    try {
      const put = await handler(new Request("http://fn.test/", { method: "PUT", headers, body: '{"id":"r","status":"approved"}' }));
      const removal = await handler(new Request("http://fn.test/?id=r", { method: "DELETE", headers }));
      await Promise.all([put.body?.cancel(), removal.body?.cancel()]);
      return [put.status, removal.status, ...sent];
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  assertEquals(await change("owner"), [200, 200, "PATCH", "DELETE"]);
  assertEquals(await change("edit"), [200, 200, "PATCH", "DELETE"]);
  assertEquals(await change("view"), [403, 403]);
  assertEquals(await change(null), [404, 404]);
  assertEquals(await change("owner", false), [404, 404]);
});

Deno.test("requirements are read as the person asking", async () => {
  const keys: (string | null)[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const { headers } = new Request(input, init);
    keys.push(headers.get("apikey"), headers.get("Authorization"));
    return Promise.resolve(Response.json([]));
  };
  try {
    const res = await handler(new Request("http://fn.test/?grant_id=g", { headers: { Authorization: `Bearer ${token}` } }));
    assertEquals(await res.json(), []);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(keys, ["anon", `Bearer ${token}`]);
});
