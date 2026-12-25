export default function NotLoaded({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div role="alert" className="mb-6 p-4 flex flex-wrap items-center gap-3 bg-red-900/20 border border-red-800 rounded-lg text-red-200">
      The {what} couldn't be loaded.
      <button onClick={onRetry} className="text-blue-400 hover:underline min-h-6">Try again</button>
    </div>
  );
}
