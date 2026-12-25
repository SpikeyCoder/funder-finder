import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@1";
import { notificationEmail } from "./notification_email.ts";
import { currentPayload, notify } from "./notify.ts";

const link = "https://fundermatch.org/tasks";

const text = (html: string) => html.replace(/<style.*?<\/style>|<title>.*?<\/title>/gs, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

Deno.test("the digest lists deadlines and tasks by date, and leaves out an empty list", () => {
  const got = notificationEmail("weekly_digest", { link, deadlines: [{ name: "Oak <b>Fund</b>", date: "2027-01-05" }], tasks: [] });
  assertStringIncludes(text(got.html), "Grant deadlines Oak &lt;b&gt;Fund&lt;/b&gt; Tue, Jan 5 ");
  assert(!got.html.includes("Tasks due"));
});

Deno.test("reminders say what is due and when, whichever way they were queued", () => {
  const report = notificationEmail("report_reminder", { link, report_title: "Final report", grant_name: "Garden Fund", due_date: "2026-12-31", days_until: 7 });
  assertEquals(report.subject, "[FunderMatch] Due in 7 days: Final report");
  assertStringIncludes(text(report.html), "Post-award requirement due in 7 days Final report Grant Garden Fund Due Thu, Dec 31, 2026 View in FunderMatch");
  const deadline = (payload: Record<string, unknown>) => {
    const { subject, html } = notificationEmail("deadline_reminder", { link, funder_name: "Oak", deadline: "2027-01-05", days_until: 1, ...payload });
    return [subject, text(html)];
  };
  for (const key of ["grant_name", "grant_title"]) {
    const [subject, body] = deadline({ [key]: "Garden Fund" });
    assertEquals(subject, "[FunderMatch] Oak deadline tomorrow");
    assertStringIncludes(body, "Grant deadline tomorrow Garden Fund Funder Oak Deadline Tue, Jan 5, 2027");
  }
  assertStringIncludes(deadline({})[1], "Oak Deadline Tue");
  assert(!deadline({})[1].includes("Funder Oak"));
  const task = text(notificationEmail("task_assignment", { link, task_title: "Budget" }).html);
  assert(!task.includes("Due") && !task.includes("Grant ") && !task.includes("undefined"), task);
});

Deno.test("a reminder to an address says who gave them the task, not what it is, and links to no project", () => {
  const { subject, html } = notificationEmail("address_reminder", { task_id: "t", by: "<b>@a.org", due_date: "2027-01-05", days_until: 1 });
  assertEquals(subject, "[FunderMatch] You have a task due tomorrow");
  for (const part of ["&lt;b&gt;@a.org gave you a task", "Tue, Jan 5, 2027", 'href="https://fundermatch.org/"', "your address is on the task"]) assertEquals([part, html.includes(part)], [part, true]);
  for (const part of ["/projects/", "/settings", "undefined"]) assertEquals([part, html.includes(part)], [part, false]);
});

Deno.test("a reminder to an address asks the database who it is from, and is not sent without an answer", async () => {
  const payload = { task_id: "t", assigned_by: "o", due_date: "2027-01-05", days_until: 1 };
  const now = (by: string | null) => currentPayload({
    rpc: (name: string, args: unknown) => {
      assertEquals([name, args], ["address_reminder_from", { _task: "t", _email: "me@b.org", _due: "2027-01-05" }]);
      return Promise.resolve({ data: by, error: null });
    },
  }, { type: "address_reminder", user_id: null, email: "me@b.org", payload });
  assertEquals([await now("o@a.org"), await now(null)], [{ ...payload, by: "o@a.org" }, null]);
});

Deno.test("new matches are counted, with the funders' scores", () => {
  const got = notificationEmail("new_match", { link, project_name: "Gardens", new_count: 3, top_matches: [{ funder_name: "Oak", match_score: 91.6 }, { funder_name: "Elm", match_score: null }] });
  assertEquals(got.subject, "[FunderMatch] 3 new funder matches for Gardens");
  assertStringIncludes(text(got.html), "Top 2 Oak 92% match Elm View matches");
});

Deno.test("text people typed is escaped, and links stay on the site", () => {
  const bad = "<img src=x>";
  for (const type of ["deadline_reminder", "task_reminder", "task_assignment", "report_reminder", "new_match", "deadline_changed", "grant_changed", "team_member_joined"]) {
    const { html } = notificationEmail(type, {
      report_title: bad, grant_name: bad, funder_name: bad, task_title: bad, project_name: bad, by: bad, member: bad, role: bad,
      field: "status", value: bad, top_matches: [{ funder_name: bad, match_score: bad }], days_until: 1, due_date: "2027-01-05", link: "https://evil.example/",
    });
    assert(!html.includes("<img src=x") && !html.includes("evil"), type);
    assertStringIncludes(html, "&lt;img src=x&gt;");
  }
});

Deno.test("every email links to its preferences, also one we don't know", () => {
  for (const type of ["team_member_joined", "something_new"]) {
    const { html } = notificationEmail(type, { member: "a@b.org", role: "Editor", link: "https://fundermatch.org/settings/team" });
    assertStringIncludes(html, 'href="https://fundermatch.org/settings"');
  }
});

Deno.test("a deadline the funder moved says which way and how far", () => {
  const mail = (old_deadline: string, new_deadline: string) => {
    const { subject, html } = notificationEmail("deadline_changed", { link, grant_name: "Garden Fund", funder_name: "Oak", old_deadline, new_deadline });
    return [subject, text(html)];
  };
  const [subject, later] = mail("2027-01-05", "2027-01-12");
  assertEquals(subject, "[FunderMatch] Deadline extended: Garden Fund");
  assertStringIncludes(later, "The deadline is 7 days later. You have more time for your application. Funder Oak New deadline Tue, Jan 12, 2027 Before Tue, Jan 5, 2027");
  const [, earlier] = mail("2027-01-05", "2027-01-04");
  assertStringIncludes(earlier, "Grant deadline moved earlier Garden Fund The deadline is 1 day earlier.");
});

Deno.test("a deadline can be moved or removed", () => {
  const mail = (value: string | null) => notificationEmail("grant_changed", { grant_name: "Oak", by: "a@b.org", field: "deadline", value, link }).subject;
  assertEquals(mail("2027-01-05"), "[FunderMatch] Oak: deadline is now Tue, Jan 5, 2027");
  assertEquals(mail(null), "[FunderMatch] Oak: deadline was removed");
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
  const now = (type: string, payload: any, row: unknown, permission: string | null = "edit", user_id: string | null = "me") => {
    const asked: string[] = [];
    let columns: string[] = [];
    const wanted = { task_assignment: "id=t", task_reminder: "id=t", grant_changed: "id=g", report_reminder: "id=r,user_id=me" }[type];
    const q = {
      select: (list: string) => (columns = list.split(", ").map((c) => c.split("(")[0]), q),
      eq: (column: string, value: string) => (asked.push(`${column}=${value}`), q),
      maybeSingle: () => {
        assertEquals(asked.join(), wanted);
        if (row === "failing") return Promise.resolve({ data: null, error: new Error("x") });
        return Promise.resolve({ data: row && Object.fromEntries(Object.entries(row).filter(([c]) => columns.includes(c))), error: null });
      },
    };
    const rpc = (_: string, args: unknown) => {
      assertEquals(args, { _project: "p", _uid: user_id });
      return Promise.resolve({ data: [{ owner_id: "o", permission }], error: null });
    };
    return currentPayload({ from: () => q, rpc }, { type, user_id, email: "me@b.org", payload });
  };
  const task = { title: "New", due_date: "2027-01-12", status: "todo", assignee_user_id: "me" };
  const queued = { task_id: "t", by: "a@b.org", task_title: "Old", due_date: "2027-01-05" };
  assertEquals(await now("task_assignment", queued, task), { task_id: "t", by: "a@b.org", task_title: "New", due_date: "2027-01-12" });
  for (const gone of [null, { ...task, status: "done" }, { ...task, assignee_user_id: "them" }, { ...task, assignee_user_id: null }]) {
    assertEquals(await now("task_assignment", queued, gone), null);
  }
  const mine = { ...task, project_id: "p", user_id: "o", assignee_email: null };
  const reminder = { task_id: "t", task_title: "Old", due_date: "2027-01-12", days_until: 1 };
  for (const row of [mine, { ...mine, user_id: "me", assignee_user_id: "them" }]) {
    assertEquals(await now("task_reminder", reminder, row), { ...reminder, task_title: "New" });
  }
  assertEquals(await now("task_reminder", reminder, mine, "view"), { ...reminder, task_title: "New" });
  for (const gone of [null, { ...mine, status: "done" }, { ...mine, due_date: "2027-01-13" }, { ...mine, assignee_user_id: "them" }, { ...mine, assignee_user_id: null }]) {
    assertEquals(await now("task_reminder", reminder, gone), null);
  }
  assertEquals(await now("task_reminder", reminder, mine, null), null);
  assertEquals(await now("task_reminder", reminder, { ...mine, assignee_user_id: null }, null, null), null);
  const status = { grant_id: "g", field: "status", value: "Won" }, deadline = { grant_id: "g", field: "deadline", value: null };
  assertEquals(await now("grant_changed", status, { pipeline_statuses: { name: "Won" } }), status);
  assertEquals(await now("grant_changed", status, { pipeline_statuses: { name: "Lost" } }), null);
  assertEquals(await now("grant_changed", deadline, { deadline: null }), deadline);
  assertEquals(await now("grant_changed", deadline, { deadline: "2027-01-05" }), null);
  assertEquals(await now("grant_changed", deadline, null), null);
  const requirement = { title: "New", due_date: "2027-01-05", status: "upcoming", project_id: "p" };
  const report = { requirement_id: "r", report_title: "Old", due_date: "2027-01-05", days_until: 7 };
  for (const permission of ["owner", "edit", "view"]) {
    assertEquals(await now("report_reminder", report, requirement, permission), { ...report, report_title: "New" });
  }
  for (const gone of [null, { ...requirement, status: "submitted" }, { ...requirement, status: "approved" }, { ...requirement, due_date: "2027-01-06" }]) {
    assertEquals(await now("report_reminder", report, gone), null);
  }
  assertEquals(await now("report_reminder", report, requirement, null), null);
  for (const [type, payload] of [["task_assignment", queued], ["task_reminder", reminder], ["grant_changed", status], ["report_reminder", report]] as const) {
    await assertRejects(() => now(type, payload, "failing"));
  }
  assertEquals(await now("new_match", { new_count: 1 }, null), { new_count: 1 });
});
