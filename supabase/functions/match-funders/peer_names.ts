/**
 * The query for grantees whose name has these words (each may be the start of a
 * longer one), for the grantee_words column. Also finds them with two words, or
 * all of them, written as one ("Foodbank", "SitStayRead"). The words are in
 * lower case, of letters a-z and digits only.
 */
export function granteeNameQuery(words: string[]): string | null {
  if (!words.length) return null;
  const spellings = [words];
  for (let i = 0; i + 1 < words.length; i += 1) {
    spellings.push([...words.slice(0, i), words[i] + words[i + 1], ...words.slice(i + 2)]);
  }
  if (words.length > 2) spellings.push([words.join('')]);
  // The longer forms of a very short word would be too many to look up.
  return spellings
    .map((spelling) => `(${spelling.map((word) => (word.length <= 2 ? word : `${word}:*`)).join(' & ')})`)
    .join(' | ');
}

/** Whether the words are in the name in this order, whatever is between them. */
export function hasWordsInOrder(name: string, words: string[]): boolean {
  const text = name.toLowerCase();
  let from = 0;
  for (const word of words) {
    const at = text.indexOf(word, from);
    if (at < 0) return false;
    from = at + word.length;
  }
  return true;
}
