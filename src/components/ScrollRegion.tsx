import type { ReactNode } from 'react';

/** Horizontal scroller for wide tables. Focusable and named, so it can be
 *  scrolled with the arrow keys as well as by touch. */
export default function ScrollRegion({ label, className = '', children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className={`relative overflow-x-auto ${className}`}>
      {children}
    </div>
  );
}
