import { draftBlocks, draftSpans } from '../lib/draftText';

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
        return <p key={i} className="whitespace-pre-line"><Spans text={block.text} /></p>;
      })}
    </div>
  );
}
