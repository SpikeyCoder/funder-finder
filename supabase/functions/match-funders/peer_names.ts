/**
 * The query for grantees whose name has these words (each may be the start of a
 * longer one), for the grantee_words column. Also finds them with two words, or
 * all of them, written as one ("Foodbank", "SitStayRead"), and "Children's",
 * which the index has as two words, for "childrens". The words are in lower
 * case, of letters a-z and digits only. Of a word and "inc", both must be next to
 * each other: "Girls Incorporated", not "Girls Club Inc".
 */
export function granteeNameQuery(words: string[]): string | null {
  if (!words.length) return null;
  if (words.length === 2 && words[1] === 'inc') {
    const [word] = words;
    const spelled = /[^s]s$/.test(word) ? `(${word} | (${word.slice(0, -1)} <-> s))` : word;
    return `(${spelled} <-> (inc | incorporated)) | ${word}inc`;
  }
  const spellings = [words];
  for (let i = 0; i + 1 < words.length; i += 1) {
    spellings.push([...words.slice(0, i), words[i] + words[i + 1], ...words.slice(i + 2)]);
  }
  if (words.length > 2) spellings.push([words.join('')]);
  const term = (word: string) => {
    // The longer forms of a very short word would be too many to look up.
    if (word.length <= 2) return word;
    return /[^s]s$/.test(word) ? `(${word}:* | ${word.slice(0, -1)} & s)` : `${word}:*`;
  };
  return spellings.map((spelling) => `(${spelling.map(term).join(' & ')})`).join(' | ');
}

/** The name with "Children's" and "CHILDREN S" as "Childrens", as IRS names mostly have it. */
export function joinPossessives(name: string): string {
  return name.replace(/([a-z0-9]{2})[^a-z0-9]+s(?![a-z0-9])/gi, '$1s');
}

/** Whether the words are in the name in this order, whatever is between them. A word and "inc" must start it: not "School for Girls Inc". */
export function hasWordsInOrder(name: string, words: string[]): boolean {
  const text = joinPossessives(name).toLowerCase();
  if (words.length === 2 && words[1] === 'inc') {
    return new RegExp(`^[^a-z0-9]*(the )?${words[0]}[^a-z0-9]*inc(orporated)?($|[^a-z0-9])`).test(text);
  }
  let from = 0;
  for (const word of words) {
    const at = text.indexOf(word, from);
    if (at < 0) return false;
    from = at + word.length;
  }
  return true;
}
