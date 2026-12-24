/**
 * upload_text.ts: the files users upload to the `grant-uploads` bucket, as
 * grant-writer and ai-draft read them.
 *
 *   - PDF:  npm:pdf-parse
 *   - DOCX: docx_text.ts
 *   - TXT:  UTF-8 decode
 *
 * The bucket accepts no other types.
 */

import { Buffer } from 'node:buffer';
import pdfParse from 'npm:pdf-parse@1.1.1';
import { docxText, singleSpaced } from './docx_text.ts';

const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const TXT = 'text/plain';

/** Keeps prompts manageable. */
const MAX_CHARS = 50_000;

/**
 * Whether *path* is one GrantWriter.tsx uploads to: `<uuid>/<uuid>.<ext>`.
 * <ext> is whatever followed the file name's last dot (the whole name if it
 * has none), so it may hold spaces, though not at its end; the excluded
 * characters are the ones isReferenceDocPath excludes.
 */
export function isGrantWriterUploadPath(path: string): boolean {
  // deno-lint-ignore no-control-regex
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[^./\\%?#\x00-\x1f\x7f]{1,255}(?<! )$/
    .test(path);
}

/** The file's type: by extension, else the type storage recorded for it. */
function fileType(path: string, storedType: string): string {
  const ext = path.split('.').pop()?.toLowerCase();
  if (ext === 'pdf') return PDF;
  if (ext === 'docx') return DOCX;
  if (ext === 'txt') return TXT;
  return storedType.split(';')[0].trim().toLowerCase();
}

/**
 * Plain text of a downloaded file, from the first *maxPages* pages if it is a
 * PDF. Throws when it can't be read as its type.
 */
export async function uploadText(file: Blob, path: string, maxPages = 50): Promise<string> {
  const type = fileType(path, file.type);
  const buffer = await file.arrayBuffer();
  const bytes = Buffer.from(buffer);

  let raw: string;
  if (type === PDF) {
    raw = (await pdfParse(bytes, { max: maxPages })).text;
  } else if (type === DOCX) {
    raw = await docxText(new Uint8Array(buffer), MAX_CHARS);
  } else if (type === TXT) {
    raw = new TextDecoder('utf-8').decode(bytes);
  } else {
    throw new Error(`Unsupported file type: ${type || 'unknown'}`);
  }

  raw = singleSpaced(raw).trim();
  if (raw.length > MAX_CHARS) {
    raw = raw.slice(0, MAX_CHARS) + '\n\n[…truncated at 50 000 characters]';
  }
  return raw;
}
