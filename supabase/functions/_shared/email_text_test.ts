import { assert, assertEquals } from "jsr:@std/assert@1";
import { htmlPayload, isEmailAddress, subjectLine, withPreferencesLink } from "./email_text.ts";

Deno.test("payload text can't add markup, and numbers stay numbers", () => {
  const p = htmlPayload({ task_title: `<a href="https://x.example">Pay</a> & 'go'`, days_until: 1, link: "https://fundermatch.org/tasks" });
  assertEquals(p.task_title, "&lt;a href=&quot;https://x.example&quot;&gt;Pay&lt;/a&gt; &amp; &#39;go&#39;");
  assertEquals(p.days_until, 1);
  assertEquals(p.link, "https://fundermatch.org/tasks");
});

Deno.test("an email's button only leads to FunderMatch", () => {
  for (const link of ["https://x.example/", "https://fundermatch.org.x.example/", "https://fundermatch.org@x.example/", "javascript:alert(1)", undefined, null]) {
    assertEquals(htmlPayload({ link }).link, "https://fundermatch.org/dashboard");
  }
  assertEquals(htmlPayload(null).link, "https://fundermatch.org/dashboard");
  assertEquals(htmlPayload({ link: `https://fundermatch.org/"><b>` }).link, "https://fundermatch.org/&quot;&gt;&lt;b&gt;");
});

Deno.test("a subject is one short line", () => {
  assertEquals(subjectLine("Task due\r\nBcc: a@b.co"), "Task due Bcc: a@b.co");
  assertEquals(subjectLine("x".repeat(300)).length, 200);
});

Deno.test("only a single address is an address", () => {
  for (const ok of ["ann@example.org", "ann.o'neil+grants@mail.example.co.uk"]) assert(isEmailAddress(ok), ok);
  for (const bad of ["Ann", "a@b", "a@x.org,b@x.org", "a@x.org;b@x.org", "Ann <a@x.org>", "a b@x.org", "a@x.org\nb@x.org", "", null, 5, "a".repeat(250) + "@x.org"]) assert(!isEmailAddress(bad), String(bad));
});

Deno.test("every email says once where to turn it off", () => {
  const added = withPreferencesLink("<h2>Task due</h2>");
  assert(added.startsWith("<h2>Task due</h2>"));
  assertEquals(added.split("https://fundermatch.org/settings").length, 2);
  assertEquals(withPreferencesLink(added), added);
});
