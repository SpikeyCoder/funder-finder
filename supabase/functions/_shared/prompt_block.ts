/** prompt_block.ts — A tagged block of data in a Claude prompt. */

// No tag can open or close inside a block; a less-than sign before a figure stays
const plain = (text: string) => text.replace(/<(?!\s*[\d$=])/g, '‹');

/** `body` as data between `tag`'s tags; empty when there is none. */
export const block = (tag: string, body: string): string =>
  body.trim() ? `<${tag}>\n${plain(body.trim())}\n</${tag}>` : '';
