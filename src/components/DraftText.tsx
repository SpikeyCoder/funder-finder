import { draftBlocks, draftSpans } from '../lib/draftText';
import ScrollRegion from './ScrollRegion';

const words = (text: string) => draftSpans(text).map(span => span.text).join('');

function Spans({ text }: { text: string }) {
  return (
    <>
      {draftSpans(text).map((span, i) => {
        const words = span.italic ? <em>{span.text}</em> : span.text;
        return span.bold ? <strong key={i} className="font-semibold text-white">{words}</strong> : <span key={i}>{words}</span>;
      })}
    </>
  );
}

const HEADING_CLASS = {
  1: 'text-lg font-bold text-white pt-2',
  2: 'text-base font-bold text-white pt-2',
  3: 'text-sm font-semibold text-white pt-1',
} as const;

/** An AI draft with its headings, lists and bold text laid out. */
export default function DraftText({ text }: { text: string }) {
  return (
    <div className="space-y-2 text-sm text-gray-300 leading-relaxed break-words">
      {draftBlocks(text).map((block, i) => {
        if (block.kind === 'rule') return <hr key={i} className="border-[#30363d]" />;
        if (block.kind === 'heading') {
          // The panel's own title is an h3
          const Tag = (['h4', 'h5', 'h6'] as const)[block.level - 1];
          return <Tag key={i} className={HEADING_CLASS[block.level]}><Spans text={block.text} /></Tag>;
        }
        if (block.kind === 'item') {
          return (
            <div key={i} className={`flex gap-2 ${block.depth ? 'ml-5' : ''}`}>
              <span className="text-gray-400 shrink-0">{block.marker}</span>
              <span className="min-w-0"><Spans text={block.text} /></span>
            </div>
          );
        }
        if (block.kind === 'table') {
          return (
            <ScrollRegion key={i} label={['Table', block.header.map(words).filter(Boolean).join(', ')].filter(Boolean).join(': ')} className="border border-[#30363d] rounded-lg">
              <table className="w-full text-xs text-left">
                <thead className="border-b border-[#30363d]">
                  <tr>{block.header.map((cell, c) => <th key={c} scope="col" className="px-2 py-1.5 align-top font-semibold text-white"><Spans text={cell} /></th>)}</tr>
                </thead>
                <tbody className="divide-y divide-[#30363d]">
                  {block.rows.map((row, r) => (
                    <tr key={r}>{row.map((cell, c) => <td key={c} className="px-2 py-1.5 align-top break-normal"><Spans text={cell} /></td>)}</tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          );
        }
        return <p key={i} className="whitespace-pre-line"><Spans text={block.text} /></p>;
      })}
    </div>
  );
}
