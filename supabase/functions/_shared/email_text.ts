// Text that people typed, on its way into an email.

const SITE = 'https://fundermatch.org/';

export function escapeHtml(input: unknown): string {
  if (input == null) return '';
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A payload whose text can go into HTML. Its link always leads to FunderMatch. */
// deno-lint-ignore no-explicit-any
export function htmlPayload(payload: any): any {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload ?? {})) {
    safe[key] = typeof value === 'string' ? escapeHtml(value) : value;
  }
  const link = String(payload?.link ?? '');
  safe.link = escapeHtml(link.startsWith(SITE) ? link : `${SITE}dashboard`);
  return safe;
}

/** A subject on one line, at most 200 characters. */
export function subjectLine(subject: string): string {
  const line = subject.replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** Whether `value` is one email address. */
export function isEmailAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 &&
    /^[^\s@,;:<>()"\\[\]]+@[^\s@,;:<>()"\\[\]]+\.[^\s@,;:<>()"\\[\].]{2,}$/.test(value);
}

/** An email's HTML with a link to turn these emails off, unless it has one. */
export function withPreferencesLink(html: string): string {
  if (html.includes(`${SITE}settings"`)) return html;
  return `${html}
        <p style="color:#6b7280;font-size:12px;">You're getting this because reminder emails are on. <a href="${SITE}settings" style="color:#2563eb;">Manage email preferences</a>.</p>`;
}
