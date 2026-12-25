/** Rows a grants table draws before Show more; thousands at once would slow the page. */
export const ROWS_AT_ONCE = 500;

export default function ShowMore({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  if (total <= shown) return null;
  return (
    <div className="flex items-center justify-center gap-3 p-3 border-t border-[#30363d] text-sm text-gray-400">
      Showing {shown.toLocaleString('en-US')} of {total.toLocaleString('en-US')}
      <button onClick={onMore} className="text-blue-400 hover:underline min-h-6">Show more</button>
    </div>
  );
}
