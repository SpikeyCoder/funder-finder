/**
 * docx_text.ts: the text of a Word file, read as a stream.
 *
 * A .docx is a zip whose text is one XML part, many times larger unpacked than
 * the file. Building a document tree from it can take more memory than a
 * function has, so this unpacks the part a piece at a time, keeps only the
 * text, and stops once it has enough.
 */

// Packed bytes at a time: one byte can unpack to a thousand
const PIECE = 4096;
const MAX_TAG = 1_000_000;
const MAX_UNPACKED = 50_000_000;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** The form a file's text is measured and used in. */
export const singleSpaced = (text: string) => text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ');

const decodeXml = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (whole, hex, dec, name) => {
    if (name) return ENTITIES[name] ?? whole;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** The packed bytes of the part that holds the document's text. */
function mainPart(zip: Uint8Array<ArrayBuffer>): { packed: Uint8Array<ArrayBuffer>; deflated: boolean } {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // The end record is last, after which only a comment of up to 65,535 bytes may come
  let end = zip.length - 22;
  while (end >= 0 && end >= zip.length - 22 - 65_535 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) throw new Error('Not a Word file');

  let at = view.getUint32(end + 16, true);
  for (let left = view.getUint16(end + 10, true); left > 0; left--) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error('Damaged Word file');
    const nameLength = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    if (/^word\/document\d*\.xml$/i.test(name)) {
      const method = view.getUint16(at + 10, true);
      if (method !== 0 && method !== 8) throw new Error('Unsupported Word file');
      const size = view.getUint32(at + 20, true);
      const local = view.getUint32(at + 42, true);
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      return { packed: zip.subarray(start, start + size), deflated: method === 8 };
    }
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  throw new Error('Word file has no document');
}

/** The document's text: all of it, or more than *maxChars* characters of it once single-spaced. */
export async function docxText(zip: Uint8Array<ArrayBuffer>, maxChars: number): Promise<string> {
  const { packed, deflated } = mainPart(zip);
  let read = 0;
  const part = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (read >= packed.length) return controller.close();
      controller.enqueue(packed.subarray(read, read += PIECE));
    },
  });
  const xml = deflated ? part.pipeThrough(new DecompressionStream('deflate-raw')) : part;

  const decoder = new TextDecoder();
  let text = '';
  let rest = '';
  let unpacked = 0;
  let inText = false;
  let inRun = false;
  let skipping = 0;

  for await (const chunk of xml) {
    unpacked += chunk.length;
    rest += decoder.decode(chunk, { stream: true });
    let done = 0;
    // Sticky: each match starts where the last ended, so a long gap is read once
    for (const { 0: whole, 1: before, 2: tag, index } of rest.matchAll(/([^<]*)<([^>]*)>/gy)) {
      done = index + whole.length;
      if (inText && skipping === 0) text += decodeXml(before);
      const name = /^\/?[\w:]*/.exec(tag)![0];
      const open = !tag.endsWith('/');
      if (name === 'w:t') inText = open;
      else if (name === '/w:t') inText = false;
      else if (name === 'w:r') inRun = open;
      else if (name === '/w:r') inRun = false;
      // A second copy: of the text box just before it, or of text that moved
      else if (name === 'mc:Fallback' || name === 'w:moveFrom') skipping += open ? 1 : 0;
      else if (name === '/mc:Fallback' || name === '/w:moveFrom') skipping--;
      else if (skipping > 0) continue;
      // Outside a run it is a tab stop's position, not a tab
      else if (name === 'w:tab' && inRun) text += '\t';
      else if ((name === 'w:br' || name === 'w:cr') && inRun) text += '\n';
      else if (name === 'w:noBreakHyphen') text += '-';
      else if (name === '/w:p') text += '\n\n';
    }
    rest = rest.slice(done);
    if (text.length > maxChars) {
      text = singleSpaced(text);
      if (text.trim().length > maxChars) break;
    }
    if (rest.length > MAX_TAG || unpacked > MAX_UNPACKED) throw new Error('Word file is too large');
  }
  return text;
}
