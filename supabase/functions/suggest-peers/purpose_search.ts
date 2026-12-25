/**
 * The query for grants whose purpose has a term's words together, for the
 * purpose_words column (which leaves out punctuation, as this does). It also
 * finds longer forms of the last word, unless that is very short ("children's"
 * ends in "s"). A term without spaces finds those that begin with its stem
 * ("mentoring", "mentorship"). Null when the term has no words.
 */
export function purposeQuery(term: string): string | null {
  const words = term.match(/[\p{L}\p{N}]+/gu);
  if (!words) return null;
  const last = words.pop()!;
  const ending = last.length <= 2 ? last : (/\s/.test(term.trim()) ? last : stemWord(last)) + ':*';
  return [...words, ending].join(' <-> ');
}

function stemWord(word: string): string {
  if (word.length <= 5) return word;
  const suffixes = [
    { suffix: 'nesses', minRoot: 4 },
    { suffix: 'ments', minRoot: 4 },
    { suffix: 'ness', minRoot: 4 },
    { suffix: 'ment', minRoot: 4 },
    { suffix: 'tion', minRoot: 3 },
    { suffix: 'sion', minRoot: 3 },
    { suffix: 'ious', minRoot: 3 },
    { suffix: 'eous', minRoot: 3 },
    { suffix: 'able', minRoot: 3 },
    { suffix: 'ible', minRoot: 3 },
    { suffix: 'ings', minRoot: 3 },
    { suffix: 'ors', minRoot: 4 },
    { suffix: 'ers', minRoot: 4 },
    { suffix: 'ing', minRoot: 3 },
    { suffix: 'ive', minRoot: 3 },
    { suffix: 'ous', minRoot: 3 },
  ];
  for (const { suffix, minRoot } of suffixes) {
    if (word.endsWith(suffix) && word.length - suffix.length >= minRoot) {
      return word.slice(0, word.length - suffix.length);
    }
  }
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 4) {
    return word.slice(0, -1);
  }
  return word;
}

/** `work` for each item, at most `atOnce` at a time. Results are in the items' order. */
export async function mapAtMost<T, R>(items: T[], atOnce: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]);
    }
  }));
  return results;
}
