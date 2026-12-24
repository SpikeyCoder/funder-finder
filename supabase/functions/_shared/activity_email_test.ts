import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { activityEmail } from "./activity_email.ts";
import { withPreferencesLink } from "./email_text.ts";
import { currentPayload, notify } from "./notify.ts";

const link = "https://fundermatch.org/tasks";

Deno.test("the digest lists deadlines and tasks by date, and leaves out an empty list", () => {
  const got = activityEmail("weekly_digest", { link, deadlines: [{ name: "Oak <b>Fund</b>", date: "2027-01-05" }], tasks: [] })!;
  assertStringIncludes(got.html, "<li>Tue, Jan 5: Oak &lt;b&gt;Fund&lt;/b&gt;</li>");
  assert(!got.html.includes("Tasks due"));
});

Deno.test("text people typed is escaped, and links stay on the site", () => {
  const bad = "<img src=x>";
  for (
    const [type, payload] of [
      ["report_reminder", { report_title: bad, grant_name: bad, days_until: 1, due_date: "2027-01-05" }],
      ["grant_changed", { grant_name: bad, by: bad, field: "status", value: bad }],
      ["team_member_joined", { member: bad, role: bad }],
    ] as const
  ) {
    const { html } = activityEmail(type, { ...payload, link: "https://evil.example/" })!;
    assert(!html.includes("<img") && !html.includes("evil"), type);
  }
});

Deno.test("every email links to its preferences, also one that links to the team page", () => {
  const { html } = activityEmail("team_member_joined", { member: "a@b.org", role: "Editor", link: "https://fundermatch.org/settings/team" })!;
  assertStringIncludes(withPreferencesLink(html), 'href="https://fundermatch.org/settings"');
});

Deno.test("a deadline can be moved or removed", () => {
  const mail = (value: string | null) => activityEmail("grant_changed", { grant_name: "Oak", by: "a@b.org", field: "deadline", value, link })!.subject;
  assertEquals(mail("2027-01-05"), "[FunderMatch] Oak: deadline is now Tue, Jan 5");
  assertEquals(mail(null), "[FunderMatch] Oak: deadline was removed");
  assertEquals(activityEmail("deadline_reminder", {}), null);
});

// deno-lint-ignore no-explicit-any
function db(prefs: any[], fail = false) {
  // deno-lint-ignore no-explicit-any
  const queued: any[] = [], removed: any[] = [];
  const supabase = {
    auth: { admin: { getUserById: (id: string) => Promise.resolve({ data: { user: { email: `${id}@x.org` } }, error: null }) } },
    from: (table: string) =>
      table === "notification_preferences"
        ? { select: () => ({ in: () => Promise.resolve({ data: prefs, error: fail ? new Error("down") : null }) }) }
        : {
          // deno-lint-ignore no-explicit-any
          insert: (row: any) => (queued.push(row), Promise.resolve({ error: null })),
          delete: () => {
            const q = { eq: () => q, is: () => q, contains: (_: string, about: unknown) => (removed.push(about), Promise.resolve({ error: null })) };
            return q;
          },
        },
  };
  return { supabase, queued, removed };
}

Deno.test("only people with the notification on get it, and a waiting one is replaced", async () => {
  const { supabase, queued, removed } = db([
    { user_id: "on", email_enabled: true, team_notifications: { status_changed: true } },
    { user_id: "never-chose", email_enabled: true, team_notifications: null },
    { user_id: "box-off", email_enabled: true, team_notifications: { status_changed: false } },
    { user_id: "all-off", email_enabled: false, team_notifications: { status_changed: true } },
  ]);
  await notify(supabase, ["on"], "status_changed", "grant_changed", { grant_id: "g" }, { value: "Won" });
  assertEquals(queued.map((q) => q.email), ["on@x.org", "never-chose@x.org"]);
  assertEquals(queued[0].payload, { value: "Won", grant_id: "g" });
  assertEquals(removed, [{ grant_id: "g" }, { grant_id: "g" }]);
});

Deno.test("a failure is logged, not thrown", async () => {
  await notify(db([], true).supabase, ["a"], "task_assigned", "task_assignment", {}, {});
});

Deno.test("an email that is no longer true is not sent, and a task's is up to date", async () => {
  // deno-lint-ignore no-explicit-any
  const now = (type: string, payload: any, row: unknown) => {
    const q = { select: () => q, eq: () => q, maybeSingle: () => Promise.resolve({ data: row, error: null }) };
    return currentPayload({ from: () => q }, { type, user_id: "me", payload });
  };
  const task = { title: "New", due_date: "2027-01-12", status: "todo", assignee_user_id: "me" };
  const queued = { task_id: "t", by: "a@b.org", task_title: "Old", due_date: "2027-01-05" };
  assertEquals(await now("task_assignment", queued, task), { task_id: "t", by: "a@b.org", task_title: "New", due_date: "2027-01-12" });
  for (const gone of [null, { ...task, status: "done" }, { ...task, assignee_user_id: "them" }, { ...task, assignee_user_id: null }]) {
    assertEquals(await now("task_assignment", queued, gone), null);
  }
  const status = { field: "status", value: "Won" }, deadline = { field: "deadline", value: null };
  assertEquals(await now("grant_changed", status, { pipeline_statuses: { name: "Won" } }), status);
  assertEquals(await now("grant_changed", status, { pipeline_statuses: { name: "Lost" } }), null);
  assertEquals(await now("grant_changed", deadline, { deadline: null }), deadline);
  assertEquals(await now("grant_changed", deadline, { deadline: "2027-01-05" }), null);
  assertEquals(await now("grant_changed", deadline, null), null);
  assertEquals(await now("new_match", { new_count: 1 }, null), { new_count: 1 });
});
