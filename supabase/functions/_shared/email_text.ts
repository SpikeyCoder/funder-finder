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

/** `link` if it leads to FunderMatch, else the dashboard. Not escaped. */
export function siteLink(link: unknown): string {
  const url = String(link ?? '');
  return url.startsWith(SITE) ? url : `${SITE}dashboard`;
}

/** A payload whose text can go into HTML. Its link always leads to FunderMatch. */
// deno-lint-ignore no-explicit-any
export function htmlPayload(payload: any): any {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload ?? {})) {
    safe[key] = typeof value === 'string' ? escapeHtml(value) : value;
  }
  safe.link = escapeHtml(siteLink(payload?.link));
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
