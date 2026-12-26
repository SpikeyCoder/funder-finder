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

// The funders table's own columns; asking for another is an error
const COLUMNS = ["foundation_ein", "apply_url", "discovered_apply_url", "programs_url", "website", "website_last_checked"];
const EIN = "061532898";
const funder = (known: Record<string, unknown> = {}) => ({ ...Object.fromEntries(COLUMNS.map((c) => [c, null])), foundation_ein: EIN, ...known });
const SURE = { deadline: "2030-01-31", confidence: "high", sure: true };

/** Adds grants; returns the lookups made and what they saved, once they are done. */
async function add(
  body: Record<string, unknown>,
  { funders = [funder()], found = SURE as Record<string, unknown>, websiteStatus = 200, website = null as string | null } = {},
) {
  // deno-lint-ignore no-explicit-any
  const saved: any[] = [], websites: string[] = [], deadlines: string[] = [], funderPages: boolean[] = [];
  const askedAs = new Set<string | null>();
  let done: Promise<unknown> = Promise.resolve();
  // deno-lint-ignore no-explicit-any
  (globalThis as any).EdgeRuntime = { waitUntil: (work: Promise<unknown>) => (done = work) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init), url = new URL(req.url), at = url.pathname.split("/").pop();
    if (url.pathname.includes("/functions/")) {
      askedAs.add(req.headers.get("authorization"));
      const asked = await req.json();
      if (at === "lookup-funder-website") {
        websites.push(asked.funder_ein);
        return Response.json({ url: website }, { status: websiteStatus });
      }
      deadlines.push(asked.url);
      funderPages.push(asked.funder_page);
      return Response.json(found);
    }
    if (at === "project_permission") return Response.json([{ owner_id: "me", permission: "owner" }]);
    if (at === "funders") {
      const unknown = [...url.searchParams.get("select")!.split(","), ...url.searchParams.keys()]
        .find((c) => c !== "select" && !COLUMNS.includes(c));
      if (unknown) return Response.json({ code: "42703", message: `column funders.${unknown} does not exist` }, { status: 400 });
      const wanted = url.searchParams.get("foundation_ein")!;
      return Response.json(funders.filter((f) => wanted.includes(String(f.foundation_ein))));
    }
    if (at === "tracked_grants" && req.method === "PATCH") {
      saved.push({ ...await req.json(), only: url.searchParams.get("deadline") });
      return new Response(null, { status: 204 });
    }
    if (at === "tracked_grants" && req.method === "POST") {
      const sent = await req.json();
      return Response.json(Array.isArray(sent) ? sent.map((g, i) => ({ id: `g${i}`, ...g })) : { id: "g", ...sent }, { status: 201 });
    }
    if (at === "tracked_grants") return Response.json([]);
    const status = { id: "s", name: "Researching", slug: "researching" };
    return Response.json(req.headers.get("accept")?.includes("object") ? status : [status]);
  };
  try {
    const res = await handler(new Request("http://fn.test", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ project_id: "p", ...body }),
    }));
    assertEquals(res.ok, true, await res.text());
    await done;
    return { saved, websites, deadlines, funderPages, askedAs: [...askedAs] };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const ONE = { funder_ein: EIN, funder_name: "F" };

test("an added grant's funder has its website looked up as the person who added it", async () => {
  const { websites, deadlines, askedAs } = await add(ONE);
  assertEquals([websites, deadlines, askedAs], [[EIN], [], [`Bearer ${token}`]]);
});

test("not when the website is known, was looked for before, or the funder isn't", async () => {
  for (const funders of [[funder({ website: "https://f.test" })], [funder({ website_last_checked: "2026-01-01" })], []]) {
    assertEquals((await add(ONE, { funders })).websites, []);
  }
  assertEquals((await add({ funder_name: "F" })).websites, []);
});

test("a deadline the lookup is sure of is saved, unless one was typed meanwhile", async () => {
  const { saved: [saved], deadlines } = await add(ONE, { funders: [funder({ website: "https://f.test", apply_url: "https://f.test/apply" })] });
  assertEquals(deadlines, ["https://f.test/apply"]);
  assertEquals([saved.deadline, saved.grant_url, saved.only], ["2030-01-31", "https://f.test/apply", "is.null"]);
  const typed = await add({ ...ONE, deadline: "2030-05-05" }, { funders: [funder({ website: "https://f.test" })] });
  assertEquals([typed.deadlines, typed.saved], [[], []]);
});

test("one it isn't sure of is not saved, only the page it came from", async () => {
  const { saved: [saved] } = await add(ONE, { funders: [funder({ website: "https://f.test" })], found: { ...SURE, sure: false } });
  assertEquals(["deadline" in saved, "deadline_source" in saved, saved.grant_url], [false, false, "https://f.test"]);
});

test("an import looks each funder up once, and at most ten", async () => {
  const eins = Array.from({ length: 15 }, (_, i) => String(100000000 + i));
  const rows = eins.flatMap((funder_ein) => [{ funder_name: "A" + funder_ein, funder_ein }, { funder_name: "B" + funder_ein, funder_ein }]);
  const unknown = await add({ import: true, rows }, { funders: eins.map((foundation_ein) => funder({ foundation_ein })) });
  assertEquals([unknown.websites, unknown.deadlines], [eins.slice(0, 10), []]);
  const known = await add({ import: true, rows }, { funders: eins.map((foundation_ein) => funder({ foundation_ein, website: `https://${foundation_ein}.test` })) });
  assertEquals([known.websites, known.deadlines], [[], eins.slice(0, 10).map((ein) => `https://${ein}.test`)]);
  assertEquals(known.saved.length, 20); // both grants of each funder
});

test("a grant's own link is read rather than the funder's page", async () => {
  const funders = [funder({ apply_url: "https://f.test/apply" })];
  const rows = ["https://f.test/arts", "f.test/youth", "see website", "jane@f.test", "mailto:a@f.test", "N.A.", "1.5", ""].map((url, i) => ({ funder_name: `F${i}`, funder_ein: EIN, url }));
  const { deadlines, saved } = await add({ import: true, rows }, { funders });
  assertEquals(deadlines, ["https://f.test/arts", "https://f.test/youth", "https://f.test/apply"]);
  assertEquals(saved.map((g) => g.grant_url).sort(), ["1.5", "N.A.", "https://f.test/apply", "https://f.test/arts", "https://f.test/youth", "jane@f.test", "mailto:a@f.test", "see website"]);
  assertEquals((await add({ ...ONE, grant_url: "https://f.test/arts" }, { funders: [] })).deadlines, ["https://f.test/arts"]);
});

test("two funders that share a page each get their own answer", async () => {
  const eins = ["100000001", "100000002"], shared = { website: "https://f.test" };
  const { deadlines, saved } = await add({ import: true, rows: eins.map((funder_ein) => ({ funder_name: "F" + funder_ein, funder_ein })) },
    { funders: eins.map((foundation_ein) => funder({ foundation_ein, ...shared })) });
  assertEquals([deadlines.length, saved.length], [2, 2]);
});

test("a website stored without https:// is read", async () => {
  const { deadlines, saved: [saved] } = await add(ONE, { funders: [funder({ apply_url: "TBD", website: "WWW.F.test" })] });
  assertEquals([deadlines, saved.grant_url], [["https://WWW.F.test"], "https://WWW.F.test"]);
});

test("an EIN typed with a dash or without its zero is found", async () => {
  for (const funder_ein of ["06-1532898", "61532898"]) assertEquals((await add({ ...ONE, funder_ein })).websites, [EIN]);
});

test("a website lookup that fails doesn't stop the deadline", async () => {
  const { saved } = await add(ONE, { funders: [funder({ programs_url: "https://f.test/p" })], websiteStatus: 500 });
  assertEquals(saved.length, 1);
});

test("a website only found now is then read for the deadline", async () => {
  const { websites, deadlines, funderPages, saved: [saved] } = await add(ONE, { website: "https://f.test" });
  assertEquals([websites, deadlines, funderPages], [[EIN], ["https://f.test"], [true]]);
  assertEquals([saved.deadline, saved.grant_url], ["2030-01-31", "https://f.test"]);
  assertEquals((await add(ONE, { website: "javascript:alert(1)" })).deadlines, []);
});

test("the page the date is on is saved, with what is due when", async () => {
  const found = { ...SURE, url: "https://f.test/dates", steps: "Letter of inquiry by January 31, 2030" };
  const { saved: [saved] } = await add(ONE, { funders: [funder({ website: "https://f.test" })], found });
  assertEquals([saved.grant_url, saved.deadline_sync_note], ["https://f.test/dates", found.steps]);
  const typed = await add({ ...ONE, grant_url: "https://f.test/arts" }, { found });
  assertEquals([typed.saved[0].grant_url, typed.funderPages], ["https://f.test/arts", [false]]);
});

test("a typed grant's link is read though its funder isn't known", async () => {
  const typed = { funder_name: "F", grant_url: "https://f.test/arts" };
  const { websites, deadlines, saved } = await add(typed);
  assertEquals([websites, deadlines, saved.length], [[], ["https://f.test/arts"], 1]);
  assertEquals((await add({ funder_name: "F" })).deadlines, []);
  const rows = ["A", " a", "B"].map((funder_name, i) => ({ funder_name, grant_title: `T${i}`, url: "https://f.test/arts" }));
  assertEquals((await add({ import: true, rows })).deadlines.length, 2);
});

test("at most ten deadlines are looked up, those of websites only found now included", async () => {
  const eins = Array.from({ length: 8 }, (_, i) => String(100000000 + i));
  const rows = eins.flatMap((funder_ein) => [{ funder_name: "A" + funder_ein, funder_ein }, { funder_name: "B" + funder_ein, url: "https://f.test" }]);
  const { websites, deadlines } = await add({ import: true, rows }, { funders: eins.map((foundation_ein) => funder({ foundation_ein })), website: "https://g.test" });
  assertEquals([websites.length, deadlines.filter((d) => d.includes("f.test")).length, deadlines.filter((d) => d.includes("g.test")).length], [8, 8, 2]);
});

test("the websites a deadline waits for are looked up first", async () => {
  const eins = Array.from({ length: 20 }, (_, i) => String(100000000 + i));
  const rows = eins.map((funder_ein, i) => ({ funder_name: "F" + i, funder_ein, deadline: i < 10 ? "2030-02-01" : null }));
  const { websites, deadlines } = await add({ import: true, rows }, { funders: eins.map((foundation_ein) => funder({ foundation_ein })), website: "https://g.test" });
  assertEquals([websites.sort(), deadlines.length], [eins.slice(10), 10]);
});
