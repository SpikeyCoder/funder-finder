import { assertEquals } from "jsr:@std/assert@1";
import { SignJWT } from "npm:jose@5.9.6";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");
Deno.env.set("JWT_SECRET", "s".repeat(32));
Deno.env.set("CRON_SECRET", "cron");
Deno.env.set("ANTHROPIC_API_KEY", "a");

let handler: (req: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => (handler = h);
await import("./index.ts");

const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject("me").setExpirationTime("1h")
  .sign(new TextEncoder().encode("s".repeat(32)));
const SIGNED_IN = { Authorization: `Bearer ${token}` };

const SITE = "http://93.184.215.14";

/**
 * Looks a page up, with Claude answering `answer`, or `answers` in turn.
 * `pages` are others of the site; `prompts` is what Claude was sent.
 */
async function lookUp(answer: unknown, { headers = SIGNED_IN as Record<string, string>, page = "<p>Apply soon</p>", status = 200, type = "text/html; charset=utf-8",
  answers = [] as unknown[], pages = {} as Record<string, string>, body: more = {} as Record<string, unknown> } = {}) {
  let asked = 0, read = 0;
  const prompts: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init), { hostname, pathname } = new URL(req.url);
    if (hostname === "api.anthropic.com") {
      prompts.push((await req.json()).messages[0].content);
      const now = answers[asked++] ?? answer;
      const text = typeof now === "string" ? now : JSON.stringify(now);
      return Promise.resolve(Response.json({ content: [{ type: "text", text }] }));
    }
    if (hostname === "db.test") return Promise.resolve(Response.json(true));
    read++;
    if (pages[pathname]?.startsWith("to ")) return new Response(null, { status: 302, headers: { Location: pages[pathname].slice(3) } });
    return Object.defineProperty(new Response(pages[pathname] ?? page, { status, headers: { "Content-Type": type } }), "url", { value: req.url });
  };
  try {
    const res = await handler(new Request("http://fn.test", {
      method: "POST",
      headers,
      body: JSON.stringify({ url: `${SITE}/grants`, ...more }),
    }));
    return { status: res.status, body: await res.json(), asked, read, prompts };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const due = (date: unknown, confidence?: unknown, what = "application") => ({ steps: [{ what, date }], confidence, notes: "" });
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

test("only signed-in people and the scheduler can look a deadline up", async () => {
  const answer = due(day(30), "high");
  for (const headers of [{}, { Authorization: "Bearer k" }, { "X-Cron-Secret": "x" }] as Record<string, string>[]) {
    const { status, asked, read } = await lookUp(answer, { headers });
    assertEquals([status, asked, read], [401, 0, 0]);
  }
  for (const headers of [SIGNED_IN, { "X-Cron-Secret": "cron" }] as Record<string, string>[]) {
    assertEquals((await lookUp(answer, { headers })).status, 200);
  }
});

test("it is sure only of a date the page states that hasn't passed", async () => {
  for (const [deadline, confidence, sure] of [
    [day(30), "high", true], [day(0), "high", true], [day(-2), "high", false],
    [day(30), "medium", false], [day(30), "low", false], [day(30), undefined, false],
  ]) {
    const { body } = await lookUp(due(deadline, confidence));
    assertEquals([body.deadline, body.sure, body.steps, body.url], [deadline, sure, null, `${SITE}/grants`]);
  }
});

test("a deadline of today is still open on a US evening", async () => {
  const realNow = Date.now;
  Date.now = () => Date.parse("2030-01-01T03:00:00Z");
  try {
    const sure = async (deadline: string) => (await lookUp(due(deadline, "high"), { headers: { "X-Cron-Secret": "cron" } })).body.sure;
    assertEquals([await sure("2029-12-31"), await sure("2029-12-30")], [true, false]);
  } finally {
    Date.now = realNow;
  }
});

test("an answer that isn't a day gives no deadline", async () => {
  for (const deadline of ["2030-02-30", "March 2030", "2030-3-1", 2030, null]) {
    const { body } = await lookUp(due(deadline, "high"));
    assertEquals([body.deadline, body.sure], [null, false]);
  }
  assertEquals((await lookUp("I can't tell.")).body.deadline, null);
});

test("an answer in a code fence with a sentence after it is read", async () => {
  const { body } = await lookUp("```json\n" + JSON.stringify(due(day(9), "high")) + "\n```\n\nIt is on the page.");
  assertEquals([body.deadline, body.sure], [day(9), true]);
});

test("a page that can't be read isn't guessed at", async () => {
  for (const page of [{ status: 403 }, { page: "<script>1</script>" }, { page: "%PDF-1.7 x", type: "application/pdf" }]) {
    const { status, body, asked } = await lookUp(due(day(30), "high"), page);
    assertEquals([status, body.deadline, body.sure, asked], [200, null, false, 0]);
    assertEquals(body.notes, "That page couldn't be read");
  }
});

test("the first thing to send is the deadline, and what follows is told", async () => {
  const two = (first: string, second: string) => ({
    steps: [{ what: "full application", date: second }, { what: "letter of inquiry", date: first }], confidence: "high",
  });
  const { body } = await lookUp(two("2090-01-31", "2090-03-31"));
  assertEquals([body.deadline, body.sure], ["2090-01-31", true]);
  assertEquals(body.steps, "Letter of inquiry by January 31, 2090, then full application by March 31, 2090");
  // Once the letter is over, a person decides whether the application is still for them
  const late = (await lookUp(two(day(-9), "2090-03-31"))).body;
  assertEquals([late.deadline, late.sure], ["2090-03-31", false]);
  // All over: the last one
  assertEquals((await lookUp(two(day(-9), day(-3)))).body.deadline, day(-3));
  assertEquals((await lookUp(due("2090-01-31", "high", "letter of inquiry"))).body.steps, "Letter of inquiry by January 31, 2090");
});

test("a date that can't be read leaves the others to a person", async () => {
  const { body } = await lookUp({ steps: [{ what: "letter", date: "soon" }, { what: "application", date: day(30) }], confidence: "high" });
  assertEquals([body.deadline, body.sure], [day(30), false]);
});

const link = (href: string, text: string) => `<a class="x" href="${href}">${text}</a>`;
const NEXT = (next: unknown) => ({ steps: [], confidence: "none", notes: "None here", next });

test("a page without a deadline is followed to the one that has it", async () => {
  const pages = { "/grants": link("/apply/", "<b>How to</b> apply"), "/apply/": link("dates", "Procedures"), "/apply/dates": "<p>Due soon</p>" };
  const answers = [NEXT(1), NEXT(1), due(day(30), "high")];
  const found = await lookUp(null, { pages, answers, body: { funder_page: true } });
  assertEquals([found.body.deadline, found.body.sure, found.body.url, found.read], [day(30), true, `${SITE}/apply/dates`, 3]);
  // For a grant's own page it may be another grant's, so a person decides
  assertEquals((await lookUp(null, { pages, answers })).body.sure, false);
});

test("it follows at most twice, and never back", async () => {
  const pages = { "/grants": link("/apply", "Apply"), "/apply": link("/grants/", "Grants") + link("/apply#x", "Apply") + link("/fund", "Funding"), "/fund": link("/loi", "LOI") };
  const { body, read, asked, prompts } = await lookUp(NEXT(1), { pages });
  assertEquals([body.deadline, body.notes, read, asked], [null, "None here", 3, 3]);
  assertEquals(prompts.map((p) => p.split("Links on the page:\n")[1]), ["1. Apply (/apply)", "1. Funding (/fund)", undefined]);
});

test("only pages of the funder's own site that may give a date are offered", async () => {
  const page = [
    link("https://other.test/apply", "Apply"), link("mailto:a@b.test", "Apply"), link("javascript:apply()", "Apply"), link("/form.pdf", "Application"),
    link("http://169.254.169.254/grants", "Grants"), link("/team", "Our team"), link("/a?x=1&amp;y=2", "Apply"),
  ].join("");
  const { prompts, read } = await lookUp(NEXT(7), { page });
  assertEquals([prompts[0].split("Links on the page:\n")[1], read], ["1. Apply (/a)", 1]);
});

test("a followed page that can't be read, or an odd answer, gives no deadline", async () => {
  const pages = { "/grants": link("/apply", "Apply"), "/apply": "<script>1</script>" };
  for (const next of [1, 0, -1, 1.5, "x", null, {}]) {
    const { status, body } = await lookUp(NEXT(next), { pages });
    assertEquals([status, body.deadline, body.sure, body.notes], [200, null, false, "None here"]);
  }
  for (const steps of [undefined, "2030-01-01", {}, [null]]) assertEquals((await lookUp({ steps, confidence: "high" })).body.deadline, null);
});

test("a page with a lot of code before its text is read", async () => {
  const page = `<style>${".a{color:red}".repeat(50_000)}</style><p>Due soon</p>` + link("/apply", "Apply");
  const { prompts: [prompt] } = await lookUp(NEXT(null), { page });
  assertEquals([prompt.includes("Due soon"), prompt.includes("color"), prompt.includes("1. Apply (/apply)")], [true, false, true]);
});

test("a step without a date doesn't stop the search", async () => {
  const pages = { "/grants": link("/what's-next/apply", "Apply"), "/what's-next/apply": "<p>Due soon</p>" };
  const undated = { steps: [{ what: "letter of inquiry", date: null }], confidence: "low", next: 1 };
  const { body } = await lookUp(null, { pages, answers: [undated, due(day(30), "high")], body: { funder_page: true } });
  assertEquals([body.deadline, body.sure, body.url], [day(30), true, `${SITE}/what's-next/apply`]);
});

test("a date a link leads to on another site is left to a person", async () => {
  for (const [to, sure] of [["http://93.184.215.99/due", false], ["/due", true]] as const) {
    const pages = { "/grants": link("/apply", "Apply"), "/apply": `to ${to}`, "/due": "<p>Due soon</p>" };
    const { body } = await lookUp(null, { pages, answers: [NEXT(1), due(day(30), "high")], body: { funder_page: true } });
    assertEquals([body.deadline, body.sure, body.url], [day(30), sure, `${SITE}/apply`]);
    // Nor when that link is the one looked up
    const again = (await lookUp(due(day(30), "high"), { pages: { ...pages, "/grants": pages["/apply"] } })).body;
    assertEquals([again.deadline, again.sure], [day(30), sure]);
  }
});

test("a page of broken links doesn't take long", async () => {
  for (const [start, broken] of [["<a ".repeat(100_000), 'href="x" '], ["", '<a href="'], ["<a ", 'href="'], ["", '<a href="x" '], ["<a href", " "]]) {
    const began = performance.now();
    await lookUp(NEXT(null), { page: `<p>Hi</p>${start}${broken.repeat(500_000 / broken.length)}` });
    assertEquals(performance.now() - began < 2000, true, broken);
  }
});
