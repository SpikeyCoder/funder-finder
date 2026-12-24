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

/** Asks for a draft with the AI and the database stood in for; also returns what was kept with the grant. */
async function draft(body: unknown, { written = "The draft", saves = true, tracked = true } = {}) {
  // deno-lint-ignore no-explicit-any
  let kept: any = null;
  // Whether it is marked as being written, after each write
  const writing: boolean[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (req.url.includes("anthropic.com")) return reply({ content: [{ type: "text", text: written }], stop_reason: "end_turn" });
    if (req.url.includes("/tracked_grant_drafts")) {
      const row = await req.json();
      if ("content" in row && !saves) return reply({ message: "no" }, 500);
      writing.push(Boolean(row.writing_since));
      if ("content" in row) kept = row;
      return new Response(null, { status: 201 });
    }
    if (req.url.includes("/tracked_grants") && req.url.includes("id=eq.g")) {
      return tracked && req.url.includes("user_id=eq.me") ? reply({ id: "g", user_id: "me", funder_name: "F" }) : reply({ message: "none" }, 406);
    }
    if (req.url.includes("/projects") || req.url.includes("/user_profiles")) return reply({ id: "p" });
    if (req.url.includes("/check_rate_limit")) return reply([{ allowed: true, count: 1 }]);
    return reply([]);
  };
  try {
    const res = await handler(new Request("http://fn.test", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    const data = await res.json();
    return { status: res.status, draft: data.draft, saved: data.saved, kept, writing };
  } finally {
    globalThis.fetch = realFetch;
  }
}
const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test({ name: "a draft is kept with its grant, for the person who asked", ...opts, fn: async () => {
  const { kept, ...res } = await draft({ grant_id: "g", project_id: "p" });
  assertEquals(res, { status: 200, draft: "The draft", saved: true, writing: [true, false] });
  assertEquals([kept.tracked_grant_id, kept.user_id, kept.content], ["g", "me", "The draft"]);
} });

Deno.test({ name: "one that can't be kept is still returned, and says so", ...opts, fn: async () => {
  assertEquals(await draft({ grant_id: "g", project_id: "p" }, { saves: false }), { status: 200, draft: "The draft", saved: false, kept: null, writing: [true, false] });
} });

Deno.test({ name: "a failed draft, a single section or someone else's grant leaves the kept draft alone", ...opts, fn: async () => {
  const failed = await draft({ grant_id: "g", project_id: "p" }, { written: "" });
  assertEquals([failed.status, failed.kept, failed.writing], [502, null, [true, false]]);
  const section = await draft({ grant_id: "g", project_id: "p", section: "Need" });
  assertEquals([section.kept, section.writing], [null, []]);
  const other = await draft({ grant_id: "g", project_id: "p" }, { tracked: false });
  assertEquals([other.status, other.kept, other.writing], [400, null, []]);
} });
