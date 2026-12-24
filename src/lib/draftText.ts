// The light markdown an AI draft is written in, as blocks to show and as plain text to paste.

// A paragraph keeps its own line breaks: a signature is one line under another.
export type DraftBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'item'; marker: string; depth: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'rule' };

export type DraftSpan = { text: string; bold?: true; italic?: true };

const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const ITEM = /^(\s*)([-*+•]|\d{1,3}[.)])\s+(.*)$/;

const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** A table line's cells: "| a | b |" is a and b. "\\|" is a bar inside a cell. */
function cells(line: string): string[] {
  const parts = line.trim().replace(/^\|/, '').replace(/\\\|/g, '\0').split('|');
  if (parts.length > 1 && !parts[parts.length - 1].trim()) parts.pop();
  return parts.map(part => part.replace(/\0/g, '|').trim());
}

/** Whether the line can be in a table: a heading or a list item with a bar in it can't. */
const isRow = (line: string | undefined) => !!line?.includes('|') && readLine(line).kind === 'paragraph';

/** Whether a table starts at the line: its header, over a rule with as many columns. */
function startsTable(lines: string[], at: number): boolean {
  const rule = lines[at + 1];
  return isRow(lines[at]) && !!rule?.includes('|') && TABLE_RULE.test(rule)
    && cells(lines[at]).length === cells(rule).length;
}

/** The table that starts at the line, and the line after it. */
function readTable(lines: string[], at: number) {
  const header = cells(lines[at]);
  const rows: string[][] = [];
  let next = at + 2;
  for (; isRow(lines[next]); next++) {
    const row = cells(lines[next]);
    // As many cells as the header has: a short row is filled, and what is over stays in the last
    rows.push(header.map((_, i) => (i === header.length - 1 ? row.slice(i).filter(Boolean).join(' | ') : row[i] ?? '')));
  }
  return { header, rows, next };
}

function readLine(line: string): DraftBlock {
  if (RULE.test(line)) return { kind: 'rule' };
  const heading = HEADING.exec(line);
  if (heading) return { kind: 'heading', level: Math.min(heading[1].length, 3) as 1 | 2 | 3, text: heading[2] };
  const item = ITEM.exec(line);
  if (item) return { kind: 'item', marker: /\d/.test(item[2]) ? item[2] : '•', depth: item[1].length >= 2 ? 1 : 0, text: item[3] };
  return { kind: 'paragraph', text: line.trim() };
}

export function draftBlocks(text: string): DraftBlock[] {
  const blocks: DraftBlock[] = [];
  const lines = text.split(/\r?\n/);
  let joins = false;
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at];
    if (!line.trim()) { joins = false; continue; }
    if (startsTable(lines, at)) {
      const { header, rows, next } = readTable(lines, at);
      at = next - 1;
      blocks.push({ kind: 'table', header, rows });
      joins = false;
      continue;
    }
    const block = readLine(line);
    const last = blocks[blocks.length - 1];
    if (joins && block.kind === 'paragraph' && last?.kind === 'paragraph') last.text += `\n${block.text}`;
    else blocks.push(block);
    joins = true;
  }
  return blocks;
}

// **bold**, or *italic* with what comes before it. An asterisk that is neither ("5 * 3", "fees (*)")
// matches nothing. No lookbehind: Safari before 16.4 can't parse it.
const MARKED = /\*\*(\S(?:.*?\S)??)\*\*(?!\*)|(^|[^*\w])\*([^\s*).,;:!?\]](?:(?:[^*\n]|\*\*[^*\n]+\*\*)*[^\s*(\[])?)\*(?![*\w])/g;

/** The text in runs, each plain, bold, italic or both. */
export function draftSpans(text: string, style: Omit<DraftSpan, 'text'> = {}): DraftSpan[] {
  const spans: DraftSpan[] = [];
  let from = 0;
  for (const m of text.matchAll(MARKED)) {
    const start = m.index + (m[2]?.length ?? 0);
    if (start > from) spans.push({ text: text.slice(from, start), ...style });
    spans.push(...(m[1] !== undefined
      ? draftSpans(m[1], { ...style, bold: true })
      : draftSpans(m[3], { ...style, italic: true })));
    from = m.index + m[0].length;
  }
  if (from < text.length) spans.push({ text: text.slice(from), ...style });
  return spans;
}

/** The draft without its marks and with its own line breaks, for a funder's form or a document. */
export function plainDraft(text: string): string {
  const plain = (marked: string) => draftSpans(marked).map(s => s.text).join('');
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at];
    if (!line.trim()) { out.push(''); continue; }
    if (startsTable(lines, at)) {
      // A tab between cells, which a document or a spreadsheet reads as columns
      const { header, rows, next } = readTable(lines, at);
      out.push(...[header, ...rows].map(row => row.map(plain).join('\t')));
      at = next - 1;
      continue;
    }
    const block = readLine(line);
    if (block.kind === 'rule' || block.kind === 'table') { out.push(''); continue; }
    const words = plain(block.text);
    out.push(block.kind === 'item' ? `${'  '.repeat(block.depth)}${block.marker} ${words}` : words);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n')
    // Not a tab at the start: it is a table's empty first cell
    .replace(/^[\n ]+|\s+$/g, '');
}
