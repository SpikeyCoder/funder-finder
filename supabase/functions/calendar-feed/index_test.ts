import { assertEquals } from "jsr:@std/assert@1";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");

let handler: (req: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => (handler = h);
await import("./index.ts");

// deno-lint-ignore no-explicit-any
const TABLES: Record<string, any> = {
  calendar_feeds: { id: "f", user_id: "me", project_id: "p", include_tasks: true },
  projects: { name: "Youth\rArts" },
  tracked_grants: [{ id: "g", project_id: "p", funder_name: "Smith, Jones; Co\r\nTrust", grant_title: "Arts\rFund", amount: "5000", deadline: "2030-01-02", pipeline_statuses: { user_id: "me", name: "Planned" } }],
  tasks: [{ id: "t", title: "Call\u2028them", description: "one\ntwo\\three", due_date: "2030-01-03", tracked_grants: null },
    { id: "t2", title: "Tab\there", description: "Ask", due_date: "2030-01-03", tracked_grants: { user_id: "me", funder_name: "Smith" } }],
  project_permission: [{ owner_id: "me", permission: "owner" }],
  compliance_requirements: [{ id: "c", project_id: "p", title: "Year\u0085end\u0007", type: "audit", status: "upcoming", due_date: "2030-01-04", tracked_grants: null }],
};

async function feed(tables: typeof TABLES) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const table = new URL(new Request(input, init).url).pathname.split("/").pop()!;
    return Promise.resolve(new Response(JSON.stringify(tables[table] ?? null), { headers: { "Content-Type": "application/json" } }));
  };
  try {
    const text = await (await handler(new Request("http://fn.test/?token=t"))).text();
    // As the bytes that are sent: half a character does not survive them
    return new TextDecoder().decode(new TextEncoder().encode(text));
  } finally {
    globalThis.fetch = realFetch;
  }
}

Deno.test("each detail of an event stays on its own line, with its line breaks kept", async () => {
  const body = (await feed(TABLES)).replaceAll("\r\n ", "");
  const lines = body.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/);
  assertEquals(lines.length, body.split("\r\n").length);
  assertEquals(lines.filter((l) => /^(X-WR-CALNAME|SUMMARY|DESCRIPTION):/.test(l) && !/ in 7 days$| tomorrow$/.test(l)), [
    "X-WR-CALNAME:FunderMatch - Youth\\nArts",
    "SUMMARY:DEADLINE: Smith\\, Jones\\; Co\\nTrust - Arts\\nFund",
    "DESCRIPTION:Status: Planned\\nAmount: $5\\,000\\nView: https://fundermatch.org/projects/p",
    "SUMMARY:TASK: Call\\nthem",
    "DESCRIPTION:one\\ntwo\\\\three",
    "SUMMARY:TASK: Tab\there",
    "DESCRIPTION:Grant: Smith\\nAsk",
    "SUMMARY:REPORT DUE: Year\\nend",
    "DESCRIPTION:Type: Audit\\nStatus: upcoming\\nView: https://fundermatch.org/projects/p",
  ]);
});

Deno.test("a calendar has the requirements of the projects its owner can see", async () => {
  assertEquals((await feed(TABLES)).includes("UID:compliance-c@"), true);
  const other = await feed({ ...TABLES, project_permission: [{ owner_id: "o", permission: null }] });
  assertEquals([other.includes("UID:compliance-"), other.includes("UID:task-t@")], [false, true]);
});

Deno.test("the file is one every calendar app can read", async () => {
  const title = "Éts" + "🎓".repeat(60);
  const body = await feed({ ...TABLES, tasks: [{ ...TABLES.tasks[0], title }] });
  assertEquals(body.split("\r\n").filter((l) => new TextEncoder().encode(l).length > 75), []);
  assertEquals(body.replaceAll("\r\n ", "").includes(`SUMMARY:TASK: ${title}\r\n`), true);
  const events = body.split("BEGIN:VEVENT").slice(1);
  assertEquals(events.map((e) => /\r\nDTSTAMP:\d{8}T\d{6}Z\r\n/.test(e)), [true, true, true]);
  const empty = await feed({ ...TABLES, tracked_grants: [], tasks: [], compliance_requirements: [] });
  assertEquals(empty.includes("\r\n\r\n"), false);
});
