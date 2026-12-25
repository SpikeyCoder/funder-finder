// What each notification email says. How they look is in email_layout.ts.

import { emailLayout } from './email_layout.ts';

/** "2027-01-05" as "Tue, Jan 5, 2027" (or without the year), whatever the server's time zone. */
function day(value: unknown, year = true): string {
  const date = new Date(`${value}T00:00:00Z`);
  return isNaN(date.getTime()) ? 'no date' : date.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(year ? { year: 'numeric' as const } : {}),
    timeZone: 'UTC',
  });
}

function inDays(value: unknown): string {
  const days = Number(value);
  return days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
}

const dated = (items: { name?: string; date?: string }[] | undefined): [string, string][] =>
  (items ?? []).map((i) => [i.name ?? '', day(i.date, false)]);

/** The subject and HTML of a notification. */
// deno-lint-ignore no-explicit-any
export function notificationEmail(type: string, payload: any): { subject: string; html: string } {
  const button = { text: 'View in FunderMatch', link: payload.link };
  switch (type) {
    case 'deadline_reminder': {
      // Reminders queued by the database call it grant_title
      const grant = payload.grant_name || payload.grant_title || payload.funder_name;
      const when = inDays(payload.days_until);
      return {
        subject: `[FunderMatch] ${payload.funder_name} deadline ${when}`,
        html: emailLayout({
          label: `Grant deadline ${when}`,
          title: grant,
          details: [['Funder', grant === payload.funder_name ? '' : payload.funder_name], ['Deadline', day(payload.deadline)]],
          button,
        }),
      };
    }
    case 'task_reminder': {
      const when = inDays(payload.days_until);
      return {
        subject: `[FunderMatch] Task due ${when}: ${payload.task_title}`,
        html: emailLayout({
          label: `Task due ${when}`,
          title: payload.task_title,
          details: [['Grant', payload.grant_name], ['Due', day(payload.due_date)]],
          button,
        }),
      };
    }
    // To someone who can't open the project, so it doesn't say what the task is
    case 'address_reminder': {
      const when = inDays(payload.days_until);
      return {
        subject: `[FunderMatch] You have a task due ${when}`,
        html: emailLayout({
          label: `Task due ${when}`,
          title: 'You have a task due',
          text: [`${payload.by} gave you a task in a project on FunderMatch, which helps nonprofits find and track grants. Ask them for the details.`],
          details: [['Due', day(payload.due_date)]],
          button: { text: 'About FunderMatch', link: 'https://fundermatch.org/' },
          footer: "You're getting this because your address is on the task. If you don't know this person, you can ignore it.",
        }),
      };
    }
    case 'task_assignment':
      return {
        subject: `[FunderMatch] Task assigned: ${payload.task_title}`,
        html: emailLayout({
          label: 'New task for you',
          title: payload.task_title,
          details: [['Assigned by', payload.by], ['Grant', payload.grant_name], ['Due', payload.due_date && day(payload.due_date)]],
          button,
        }),
      };
    case 'report_reminder': {
      const when = inDays(payload.days_until);
      return {
        subject: `[FunderMatch] Due ${when}: ${payload.report_title}`,
        html: emailLayout({
          label: `Post-award requirement due ${when}`,
          title: payload.report_title,
          details: [['Grant', payload.grant_name], ['Due', day(payload.due_date)]],
          button,
        }),
      };
    }
    case 'weekly_digest':
      return {
        subject: '[FunderMatch] Your next two weeks',
        html: emailLayout({
          label: 'Weekly digest',
          title: 'Your next two weeks',
          lists: [
            { title: 'Grant deadlines', items: dated(payload.deadlines) },
            { title: 'Tasks due', items: dated(payload.tasks) },
          ],
          button: { ...button, text: 'Open FunderMatch' },
        }),
      };
    case 'new_match': {
      const top: { funder_name?: string; match_score?: number }[] = Array.isArray(payload.top_matches) ? payload.top_matches : [];
      const count = Number(payload.new_count) || top.length;
      const matches = `${count} new funder match${count === 1 ? '' : 'es'}`;
      const project = payload.project_name || 'your project';
      const more = count - top.length;
      return {
        subject: `[FunderMatch] ${matches} for ${project}`,
        html: emailLayout({
          label: 'New matches',
          title: `${matches} for ${project}`,
          lists: [{
            title: more > 0 ? `Top ${top.length}` : 'Funders',
            items: top.map((m) => [
              m.funder_name || 'Funder',
              m.match_score != null && Number.isFinite(Number(m.match_score)) ? `${Math.round(Number(m.match_score))}% match` : '',
            ]),
          }],
          button: { ...button, text: 'View matches' },
        }),
      };
    }
    case 'deadline_changed': {
      // The funder moved it; grant_changed is a teammate's edit
      const grant = payload.grant_name || payload.funder_name;
      const moved = Math.round((Date.parse(payload.new_deadline) - Date.parse(payload.old_deadline)) / 86_400_000);
      const by = `${Math.abs(moved)} day${Math.abs(moved) === 1 ? '' : 's'}`;
      const how = moved > 0 ? 'extended' : moved < 0 ? 'moved earlier' : 'changed';
      return {
        subject: `[FunderMatch] Deadline ${how}: ${grant}`,
        html: emailLayout({
          label: `Grant deadline ${how}`,
          title: grant,
          text: [
            moved > 0
              ? `The deadline is ${by} later. You have more time for your application.`
              : moved < 0
              ? `The deadline is ${by} earlier. Check that your plan still fits.`
              : 'The deadline of a grant you track has changed.',
          ],
          details: [
            ['Funder', grant === payload.funder_name ? '' : payload.funder_name],
            ['New deadline', day(payload.new_deadline)],
            ['Before', day(payload.old_deadline)],
          ],
          button,
        }),
      };
    }
    case 'grant_changed': {
      const status = payload.field === 'status';
      const value = status ? payload.value : payload.value ? day(payload.value) : 'Removed';
      const what = status ? `status is now ${value}` : payload.value ? `deadline is now ${value}` : 'deadline was removed';
      return {
        subject: `[FunderMatch] ${payload.grant_name}: ${what}`,
        html: emailLayout({
          label: status ? 'Grant status changed' : 'Grant deadline changed',
          title: payload.grant_name,
          details: [[status ? 'New status' : 'New deadline', value], ['Changed by', payload.by]],
          button,
        }),
      };
    }
    case 'team_member_joined':
      return {
        subject: `[FunderMatch] ${payload.member} joined your team`,
        html: emailLayout({
          label: 'Your team',
          title: `${payload.member} joined your team`,
          text: [`They accepted the invitation as ${payload.role}.`],
          button: { ...button, text: 'See your team' },
        }),
      };
    default:
      return {
        subject: '[FunderMatch] Notification',
        html: emailLayout({
          label: 'Notification',
          title: 'You have a new notification',
          button: { text: 'Open FunderMatch', link: payload.link },
        }),
      };
  }
}
