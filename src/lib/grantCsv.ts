import Papa from 'papaparse';

export type CsvRow = Record<string, string>;
export const GRANT_FIELDS = ['funder_name', 'grant_title', 'amount', 'deadline', 'status', 'notes', 'url'] as const;
export type GrantField = (typeof GRANT_FIELDS)[number];
export type ColumnChoice = Partial<Record<GrantField, string>>;

export interface GrantRow {
  funder_name: string; grant_title: string | null; amount: number | null; deadline: string | null;
  status: string | null; notes: string | null; url: string | null;
}

/** Reads a CSV file's text. `shifted` counts rows with more cells than there are columns. */
export function readCsv(text: string): { headers: string[]; rows: CsvRow[]; shifted: number } {
  const unnamed = new Set<string>();
  const { data, errors, meta } = Papa.parse<CsvRow & { __parsed_extra?: string[] }>(text, {
    header: true, skipEmptyLines: 'greedy',
    transformHeader: (h, i) => {
      if (h.trim()) return h.trim();
      unnamed.add(`Column ${i + 1}`);
      return `Column ${i + 1}`;
    },
  });
  // After a stray quote, the rest of the file can end up in one cell
  const quote = errors.find(e => e.type === 'Quotes');
  if (quote) throw new Error(`Row ${(quote.row ?? 0) + 1} has a quotation mark that isn't closed. Fix it in your spreadsheet, then try again.`);
  const headers = (meta.fields ?? []).filter(h => !unnamed.has(h) || data.some(row => row[h]?.trim()));
  const rows = data.map(row => Object.fromEntries(headers.map(h => [h, (row[h] ?? '').trim()])));
  if (!rows.length) throw new Error('No rows found under the column names.');
  return { headers, rows, shifted: data.filter(row => row.__parsed_extra?.some(cell => cell.trim())).length };
}

const HINTS: Record<GrantField, string[]> = {
  funder_name: ['funder name', 'funder', 'foundation', 'organization'],
  grant_title: ['grant title', 'title', 'grant name', 'opportunity', 'program'],
  amount: ['amount'],
  deadline: ['deadline', 'due', 'closing date', 'close date'],
  status: ['status'],
  notes: ['notes', 'note'],
  url: ['url', 'link'],
};

/** The column that most likely fills each field; no column fills two. */
export function guessColumns(headers: string[]): ColumnChoice {
  const choice: ColumnChoice = {};
  for (const field of GRANT_FIELDS) {
    const free = headers.filter(h => !Object.values(choice).includes(h));
    for (const hint of HINTS[field]) {
      const found = free.find(h => h.toLowerCase() === hint) ?? free.find(h => h.toLowerCase().includes(hint));
      if (found) { choice[field] = found; break; }
    }
  }
  return choice;
}

/** "$1,234.50" as a number; null for anything that isn't one plain amount. */
export function readAmount(text: string): number | null {
  const bare = text.replace(/^(usd|us\$|[$€£])\s*|\s*(usd|[$€£])$/gi, '');
  return /^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(bare) ? Number(bare.replace(/,/g, '')) : null;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** A date as YYYY-MM-DD. 3/4/2026 is March 4, unless only the other order is a date. */
export function readDay(cell: string): string | null {
  const text = cell.replace(/[T ]+\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?\s*([ap]\.?m\.?)?\s*(Z|[+-]\d{2}(:?\d{2})?)?$/i, '');
  const day = (year: string, m: number, d: number) => {
    const y = +year + (year.length === 2 ? 2000 : 0);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date.toISOString().slice(0, 10) : null;
  };
  let m = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) return day(m[1], +m[2], +m[3]);
  m = text.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})$/);
  if (m) return day(m[3], +m[2], +m[1]);
  m = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})$/);
  if (m) return day(m[3], +m[1], +m[2]) ?? day(m[3], +m[2], +m[1]);
  m = text.match(/^(\d{1,2})[ -]([a-z]{3,9})\.?,?[ -](\d{4}|\d{2})$/i) ?? text.match(/^([a-z]{3,9})\.? (\d{1,2}),? (\d{4}|\d{2})$/i);
  if (!m) return null;
  const [d, name] = /^\d/.test(m[1]) ? [m[1], m[2]] : [m[2], m[1]];
  const month = MONTHS.findIndex(full => full.startsWith(name.toLowerCase()) || (full === 'september' && /^sept$/i.test(name)));
  return month < 0 ? null : day(m[3], month + 1, +d);
}

/** A web address, with https:// added when it was left off. */
export function readLink(text: string): string | null {
  const link = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  return /^https?:\/\/[^\s/?#@]+\.[^\s/?#@.]{2,}([/?#]\S*)?$/i.test(link) ? link : null;
}

/** The rows as grants. Rows without a funder are left out, and cells that can't be read are left blank; both are counted. */
export function toGrants(rows: CsvRow[], choice: ColumnChoice) {
  const unread = { amount: 0, deadline: 0, url: 0 };
  const grants: GrantRow[] = [];
  for (const row of rows) {
    const cell = (field: GrantField) => (choice[field] ? row[choice[field]] : '') || '';
    const funder_name = cell('funder_name');
    if (!funder_name) continue;
    const read = <T,>(field: keyof typeof unread, as: (text: string) => T | null) => {
      const text = cell(field);
      const value = text ? as(text) : null;
      if (text && value === null) unread[field]++;
      return value;
    };
    grants.push({
      funder_name, grant_title: cell('grant_title') || null, amount: read('amount', readAmount), deadline: read('deadline', readDay),
      status: cell('status') || null, notes: cell('notes') || null, url: read('url', readLink),
    });
  }
  return { grants, noFunder: rows.length - grants.length, unread };
}

const BATCH = 200;
export interface ImportProgress { sent: number; imported: number; skipped: number; failed: number }
export const NOTHING_SENT: ImportProgress = { sent: 0, imported: 0, skipped: 0, failed: 0 };

/**
 * Sends the grants a batch at a time, reporting after each. Throws if a batch
 * fails; calling again with the last progress goes on from there, and the
 * server skips any it already saved.
 */
export async function sendGrants(
  grants: GrantRow[], from: ImportProgress,
  send: (rows: GrantRow[]) => Promise<{ imported: number; skipped?: number; errors?: unknown[] }>,
  onProgress: (progress: ImportProgress) => void,
): Promise<ImportProgress> {
  let progress = from;
  while (progress.sent < grants.length) {
    const rows = grants.slice(progress.sent, progress.sent + BATCH);
    const saved = await send(rows);
    progress = {
      sent: progress.sent + rows.length, imported: progress.imported + saved.imported,
      skipped: progress.skipped + (saved.skipped ?? 0), failed: progress.failed + (saved.errors?.length ?? 0),
    };
    onProgress(progress);
  }
  return progress;
}
