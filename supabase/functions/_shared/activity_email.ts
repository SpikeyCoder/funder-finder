// The weekly digest, post-award report reminders and team emails.

import { escapeHtml, htmlPayload } from './email_text.ts';

const button = (link: string, text: string) =>
  `<p><a href="${link}" style="display:inline-block;padding:12px 24px;background:#2563eb;color:white;text-decoration:none;border-radius:6px;">${text}</a></p>`;

/** "2027-01-05" as "Tue, Jan 5", whatever the server's time zone. */
function day(value: unknown): string {
  const date = new Date(`${value}T00:00:00Z`);
  return isNaN(date.getTime())
    ? 'no date'
    : date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function list(title: string, items: { name?: string; date?: string }[] | undefined): string {
  if (!items?.length) return '';
  return `<h3>${title}</h3><ul>${items.map((i) => `<li>${day(i.date)}: ${escapeHtml(i.name)}</li>`).join('')}</ul>`;
}

/** The subject and HTML for one of these types, or null for any other. */
// deno-lint-ignore no-explicit-any
export function activityEmail(type: string, payload: any): { subject: string; html: string } | null {
  const safe = htmlPayload(payload);
  switch (type) {
    case 'weekly_digest':
      return {
        subject: '[FunderMatch] Your next two weeks',
        html: `
        <h2>Your next two weeks</h2>
        ${list('Grant deadlines', payload.deadlines)}
        ${list('Tasks due', payload.tasks)}
        ${button(safe.link, 'Open FunderMatch')}`,
      };
    case 'report_reminder': {
      const days = Number(payload.days_until);
      const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
      return {
        subject: `[FunderMatch] Due ${when}: ${payload.report_title}`,
        html: `
        <h2>Post-award requirement due ${when}</h2>
        <p><strong>${safe.report_title}</strong></p>
        <p>Grant: ${safe.grant_name}</p>
        <p>Due: <strong>${day(payload.due_date)}</strong></p>
        ${button(safe.link, 'View in FunderMatch')}`,
      };
    }
    case 'grant_changed': {
      const status = payload.field === 'status';
      const what = status ? `status is now ${payload.value}` : payload.value ? `deadline is now ${day(payload.value)}` : 'deadline was removed';
      return {
        subject: `[FunderMatch] ${payload.grant_name}: ${what}`,
        html: `
        <h2>${safe.grant_name}</h2>
        <p>${safe.by} changed this grant. Its ${escapeHtml(what)}.</p>
        ${button(safe.link, 'View in FunderMatch')}`,
      };
    }
    case 'team_member_joined':
      return {
        subject: `[FunderMatch] ${payload.member} joined your team`,
        html: `
        <h2>${safe.member} joined your team</h2>
        <p>They accepted the invitation as ${safe.role}.</p>
        ${button(safe.link, 'See your team')}`,
      };
    default:
      return null;
  }
}
