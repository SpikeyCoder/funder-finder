/** A pipeline status: the status color is a dot, the name stays in body text.
 *  Status colors are user-chosen, so using them for the text can't guarantee
 *  readable contrast in either theme. */
export default function StatusPill({ name, color }: { name: string; color?: string | null }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium px-2 py-1 rounded-full bg-[#21262d] border border-[#30363d] text-gray-200">
      <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: color || '#9ca3af' }} aria-hidden="true" />
      {name}
    </span>
  );
}
