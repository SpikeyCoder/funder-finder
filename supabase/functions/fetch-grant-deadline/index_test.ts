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

/** Looks a page up, with Claude answering `answer`. */
async function lookUp(answer: unknown, { headers = SIGNED_IN as Record<string, string>, page = "<p>Apply soon</p>", status = 200, type = "text/html; charset=utf-8" } = {}) {
  let asked = 0, read = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const { hostname } = new URL(new Request(input, init).url);
    if (hostname === "api.anthropic.com") {
      asked++;
      const text = typeof answer === "string" ? answer : JSON.stringify(answer);
      return Promise.resolve(Response.json({ content: [{ type: "text", text }] }));
    }
    if (hostname === "db.test") return Promise.resolve(Response.json(true));
    read++;
    return Promise.resolve(new Response(page, { status, headers: { "Content-Type": type } }));
  };
  try {
    const res = await handler(new Request("http://fn.test", {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "http://93.184.215.14/grants" }),
    }));
    return { status: res.status, body: await res.json(), asked, read };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

test("only signed-in people and the scheduler can look a deadline up", async () => {
  const answer = { deadline: day(30), confidence: "high", notes: "" };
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
    const { body } = await lookUp({ deadline, confidence, notes: "" });
    assertEquals([body.deadline, body.sure], [deadline, sure]);
  }
});

test("a deadline of today is still open on a US evening", async () => {
  const realNow = Date.now;
  Date.now = () => Date.parse("2030-01-01T03:00:00Z");
  try {
    const sure = async (deadline: string) => (await lookUp({ deadline, confidence: "high" }, { headers: { "X-Cron-Secret": "cron" } })).body.sure;
    assertEquals([await sure("2029-12-31"), await sure("2029-12-30")], [true, false]);
  } finally {
    Date.now = realNow;
  }
});

test("an answer that isn't a day gives no deadline", async () => {
  for (const deadline of ["2030-02-30", "March 2030", "2030-3-1", 2030, null]) {
    const { body } = await lookUp({ deadline, confidence: "high", notes: "" });
    assertEquals([body.deadline, body.sure], [null, false]);
  }
  assertEquals((await lookUp("I can't tell.")).body.deadline, null);
});

test("an answer in a code fence with a sentence after it is read", async () => {
  const { body } = await lookUp("```json\n" + JSON.stringify({ deadline: day(9), confidence: "high" }) + "\n```\n\nIt is on the page.");
  assertEquals([body.deadline, body.sure], [day(9), true]);
});

test("a page that can't be read isn't guessed at", async () => {
  for (const page of [{ status: 403 }, { page: "<script>1</script>" }, { page: "%PDF-1.7 x", type: "application/pdf" }]) {
    const { status, body, asked } = await lookUp({ deadline: day(30), confidence: "high" }, page);
    assertEquals([status, body.deadline, body.sure, asked], [200, null, false, 0]);
    assertEquals(body.notes, "That page couldn't be read");
  }
});
