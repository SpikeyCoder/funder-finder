// The look every FunderMatch email shares. Tables and inline styles, which is what mail apps draw reliably.

import { escapeHtml, siteLink } from './email_text.ts';

export interface EmailContent {
  /** A few words above the title: what kind of email this is. */
  label: string;
  title: string;
  /** Paragraphs under the title. */
  text?: string[];
  /** Label and value pairs; one without a value is left out. */
  details?: [string, unknown][];
  /** Titled lists, each item with a note on the right; an empty one is left out. */
  lists?: { title: string; items: [string, string][] }[];
  button: { text: string; link: unknown };
  /** Replaces the line about email preferences. */
  footer?: string;
}

const FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;";
const table = (rows: string, style = '') =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;${style}">${rows}</table>`;

/** The email's HTML. Everything in `content` is plain text and is escaped here. */
export function emailLayout({ label, title, text = [], details = [], lists = [], button, footer }: EmailContent): string {
  const cell = 'padding:10px 0;border-top:1px solid #e5e7eb;font-size:15px;line-height:22px;vertical-align:top;';
  const shown = details.filter(([, value]) => value != null && value !== '');
  const body = [
    ...text.map((line) => `<p style="margin:0 0 16px;font-size:16px;line-height:24px;color:#374151;">${escapeHtml(line)}</p>`),
    shown.length > 0 && table(
      shown.map(([name, value]) =>
        `<tr><td width="112" style="${cell}color:#6b7280;">${escapeHtml(name)}</td><td style="${cell}color:#111827;font-weight:600;word-break:break-word;">${escapeHtml(value)}</td></tr>`
      ).join(''),
      'margin:0 0 24px;border-bottom:1px solid #e5e7eb;',
    ),
    ...lists.filter((list) => list.items.length > 0).map((list) =>
      `<h2 style="margin:0 0 8px;font-size:15px;line-height:22px;color:#111827;">${escapeHtml(list.title)}</h2>` + table(
        list.items.map(([name, note]) =>
          `<tr><td style="${cell}color:#111827;word-break:break-word;">${escapeHtml(name)}</td><td align="right" style="${cell}padding-left:16px;color:#4b5563;white-space:nowrap;">${escapeHtml(note)}</td></tr>`
        ).join(''),
        'margin:0 0 24px;border-bottom:1px solid #e5e7eb;',
      )
    ),
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#2563eb" style="border-radius:6px;"><a href="${escapeHtml(siteLink(button.link))}" style="display:inline-block;padding:12px 24px;font-size:16px;line-height:24px;font-weight:600;color:#ffffff;text-decoration:none;">${escapeHtml(button.text)}</a></td></tr></table>`,
  ].filter(Boolean).join('\n');
  const foot = footer
    ? escapeHtml(footer)
    : `You're getting this because email notifications are on. <a href="https://fundermatch.org/settings" style="color:#4b5563;text-decoration:underline;">Manage email preferences</a>`;
  // What an inbox shows after the subject
  const preview = [...text, ...shown.map(([name, value]) => `${name}: ${value}`)].join(' · ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;">
<div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f4f6" style="${FONT}">
<tr><td align="center" style="padding:32px 16px;">
<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;text-align:left;${FONT}">
<tr><td style="padding:0 0 16px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td><img src="https://fundermatch.org/email-logo.png" width="32" height="32" alt="" style="display:block;border:0;"></td>
<td style="padding-left:10px;font-size:18px;line-height:32px;font-weight:700;color:#111827;${FONT}">FunderMatch</td>
</tr></table>
</td></tr>
<tr><td bgcolor="#ffffff" style="padding:32px 24px;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;${FONT}">
<p style="margin:0 0 8px;font-size:14px;line-height:20px;font-weight:600;color:#1d4ed8;">${escapeHtml(label)}</p>
<h1 style="margin:0 0 20px;font-size:22px;line-height:30px;font-weight:700;color:#111827;word-break:break-word;">${escapeHtml(title)}</h1>
${body}
</td></tr>
<tr><td style="padding:16px 0 0;font-size:13px;line-height:20px;color:#4b5563;${FONT}">${foot}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}
