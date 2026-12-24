import { assert, assertEquals } from "jsr:@std/assert@1";
import { escapeHtml, isEmailAddress, siteLink, subjectLine } from "./email_text.ts";

Deno.test("text can't add markup", () => {
  assertEquals(escapeHtml(`<a href="https://x.example">Pay</a> & 'go'`), "&lt;a href=&quot;https://x.example&quot;&gt;Pay&lt;/a&gt; &amp; &#39;go&#39;");
});

Deno.test("an email's button only leads to FunderMatch", () => {
  assertEquals(siteLink("https://fundermatch.org/tasks"), "https://fundermatch.org/tasks");
  for (const link of ["https://x.example/", "https://fundermatch.org.x.example/", "https://fundermatch.org@x.example/", "javascript:alert(1)", undefined, null]) {
    assertEquals(siteLink(link), "https://fundermatch.org/dashboard");
  }
});

Deno.test("a subject is one short line", () => {
  assertEquals(subjectLine("Task due\r\nBcc: a@b.co"), "Task due Bcc: a@b.co");
  assertEquals(subjectLine("x".repeat(300)).length, 200);
});

Deno.test("only a single address is an address", () => {
  for (const ok of ["ann@example.org", "ann.o'neil+grants@mail.example.co.uk"]) assert(isEmailAddress(ok), ok);
  for (const bad of ["Ann", "a@b", "a@x.org,b@x.org", "a@x.org;b@x.org", "Ann <a@x.org>", "a b@x.org", "a@x.org\nb@x.org", "", null, 5, "a".repeat(250) + "@x.org"]) assert(!isEmailAddress(bad), String(bad));
});
