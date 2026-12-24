import { isGrantWriterUploadPath, uploadText } from './upload_text.ts';

function assertEquals(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error(`expected ${expected}, got ${actual}`);
}

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
/** One page that says "Hello from PDF" */
const PDF = bytes('JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMTAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0NCA+PgpzdHJlYW0KQlQgL0YxIDEyIFRmIDEwIDUwIFRkIChIZWxsbyBmcm9tIFBERikgVGogRVQKZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTggMDAwMDAgbiAKMDAwMDAwMDExNSAwMDAwMCBuIAowMDAwMDAwMjQxIDAwMDAwIG4gCjAwMDAwMDAzMzUgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA2IC9Sb290IDEgMCBSID4+CnN0YXJ0eHJlZgo0MDUKJSVFT0YK');
/** One paragraph that says "Hello from Word" */
const DOCX = bytes('UEsDBBQAAAAIAB1kl126d6ScywAAAFMBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbJWQvVLDQAyEX+XmWiYnQ0HB2E4BtEDBC2jOsn3D/c1JCeHtkRNIQUcp7Wq/HfX7U4rmSI1DyYO9dZ3dj/37VyU2qmQe7CpSHwDYr5SQXamUVZlLSyg6tgUq+g9cCO667h58yUJZdrJl2LF/ohkPUczzSdcXSqPI1jxejBtrsFhrDB5FdTjm6Q9l90Nwenn28Boq36jBwti/av0WJjJv2OQFk8bBZ2kTTMUfkiLcZvwXr8xz8HS939JqK56YQ15SdFclYci/PeD8tvEbUEsDBBQAAAAIAB1kl13+xpu/lAAAAAUBAAALAAAAX3JlbHMvLnJlbHONzzsOwjAMBuCrRD5A3DIwoKRdWFgrLhClblrRPOSE1+3JwEARA6N///osq/7hV3EjzksMGlrZQN+pgVZTapDnJWVRGyFrmEtJB8RsZ/Imy5go1M0U2ZtSR3aYjL0YR7hrmj3ypwFbU5xGDdyCOD8T/SPHaVosHaO9egrlx4GvRpUNOyoa7pFHHN+xrCxgp3DzYPcCUEsDBBQAAAAIAB1kl11RUptkiAAAALYAAAARAAAAd29yZC9kb2N1bWVudC54bWxFjksOwyAMRK+COEBMu+giymfbG3RNA0mQMEaGlPb2hXTRzRt5RjPyML/Ri5fl5CiM8tIpOU9D6Q0tB9qQRY1D6sso95xjD5CW3aJOHUUbarYSo8715A0KsYlMi03JhQ09XJW6AWoXZJt8kvk0jQ3ckKe79Z7EyoTiUdsDNLORT8aTvyL8n5q+UEsBAhQDFAAAAAgAHWSXXbp3pJzLAAAAUwEAABMAAAAAAAAAAAAAAIABAAAAAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAMUAAAACAAdZJdd/sabv5QAAAAFAQAACwAAAAAAAAAAAAAAgAH8AAAAX3JlbHMvLnJlbHNQSwECFAMUAAAACAAdZJddUVKbZIgAAAC2AAAAEQAAAAAAAAAAAAAAgAG5AQAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAMAAwC5AAAAcAIAAAAA');

const FOLDER = '0f8fad5b-d9cb-469f-a165-70867728950e';
const FILE = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

Deno.test('reads the text of a PDF, a Word file and a text file', async () => {
  assertEquals(await uploadText(new Blob([PDF]), 'a/b.pdf'), 'Hello from PDF');
  assertEquals(await uploadText(new Blob([DOCX]), 'a/b.DOCX'), 'Hello from Word');
  assertEquals(await uploadText(new Blob(['Hello \t text\r\n']), 'a/b.txt'), 'Hello text');
});

/** A Word file whose document part is *body*'s paragraphs */
async function docx(body: Iterable<string>, part = 'word/document.xml') {
  const xml = new Blob(['<?xml version="1.0"?><w:document xmlns:w="w"><w:body>', ...body, '</w:body></w:document>']);
  const packed = new Uint8Array(await new Response(xml.stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  const name = new TextEncoder().encode(part);
  const local = new DataView(new ArrayBuffer(30));
  local.setUint32(0, 0x04034b50, true);
  local.setUint16(8, 8, true);
  local.setUint32(18, packed.length, true);
  local.setUint16(26, name.length, true);
  const entry = new DataView(new ArrayBuffer(46));
  entry.setUint32(0, 0x02014b50, true);
  entry.setUint16(10, 8, true);
  entry.setUint32(20, packed.length, true);
  entry.setUint16(28, name.length, true);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(10, 1, true);
  end.setUint32(16, 30 + name.length + packed.length, true);
  return new Blob([local.buffer, name, packed, entry.buffer, name, end.buffer]);
}
const p = (runs: string) => `<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>${runs}</w:p>`;
const t = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;

Deno.test('a Word file keeps its text, tabs and line breaks, and nothing else', async () => {
  const file = await docx([
    p(t('Caf\u00e9 &amp; &lt;b&gt; ') + t('&#233;&#x2019;')),
    p(`<w:r><w:t>one</w:t><w:tab/><w:t>two</w:t><w:br/><w:t>three</w:t><w:t/></w:r>`),
    p(`<w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:r><w:instrText>PAGE</w:instrText></w:r>`),
    `<mc:AlternateContent><mc:Choice>${p(t('box'))}</mc:Choice><mc:Fallback>${p(t('box'))}</mc:Fallback></mc:AlternateContent>`,
    p(`<w:moveFrom w:id="1">${t('moved')}</w:moveFrom><w:moveTo w:id="2"><w:r><w:rPr><w:moveFrom w:id="3"/></w:rPr><w:t>12</w:t><w:noBreakHyphen/><w:t>345</w:t></w:r></w:moveTo>`),
    p(t('end')),
  ], 'word/document2.xml');
  assertEquals(await uploadText(file, 'a/b.docx'), 'Caf\u00e9 & <b> \u00e9\u2019\n\none two\nthree\n\n\n\nbox\n\n12-345\n\nend');
});

Deno.test('a Word file of any length is read up to the limit', async () => {
  const text = await uploadText(await docx(Array(400_000).fill(p(t('A  paragraph   of a very long grant.')))), 'a/b.docx');
  assertEquals(text.endsWith('[…truncated at 50 000 characters]'), true);
  assertEquals(text.length > 50_000, true);
  assertEquals(text.startsWith('A paragraph of a very long grant.\n\nA paragraph'), true);
});

Deno.test('a name without a known extension is read by its stored type', async () => {
  assertEquals(await uploadText(new Blob([PDF], { type: 'application/pdf' }), 'a/b.My grant'), 'Hello from PDF');
});

Deno.test('a file it cannot read throws instead of returning its raw bytes', async () => {
  for (const [file, path] of [[new Blob([PDF]), 'a/b.doc'], [new Blob(['not a pdf']), 'a/b.pdf'], [new Blob([PDF]), 'a/b.docx'],
    [new Blob([DOCX.slice(0, 300)]), 'a/b.docx'], [await docx([], 'word/styles.xml'), 'a/b.docx']] as const) {
    let threw = false;
    try {
      await uploadText(file, path);
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
  }
});

Deno.test('isGrantWriterUploadPath accepts only the paths the app uploads to', () => {
  for (const ext of ['pdf', 'DOCX', 'txt', 'My grant']) {
    assertEquals(isGrantWriterUploadPath(`${FOLDER}/${FILE}.${ext}`), true);
  }
  for (
    const path of [
      '', 'a/b.pdf', `${FILE}.pdf`, `${FOLDER}/${FILE}`, `/${FOLDER}/${FILE}.pdf`, `${FOLDER}/../${FILE}.pdf`,
      `${FOLDER}/${FILE}.pdf/x`, `${FOLDER}/${FILE}.a.pdf`, `${FOLDER}/${FILE}.pdf `, `${FOLDER}/${FILE}.pdf\n`,
      ...['%', '?', '#', '\\'].map((c) => `${FOLDER}/${FILE}.pdf${c}x`),
      `reference-docs/${FOLDER}/${FILE}/1.pdf`,
    ]
  ) {
    assertEquals(isGrantWriterUploadPath(path), false);
  }
});
