export interface WordPosition {
  word: string;
  start: number;
  end: number;
}

/** The first word at or after an offset. */
export function wordFrom(text: string, from: number): WordPosition | null {
  const words = /\S+/g;
  words.lastIndex = from;
  const match = words.exec(text);
  return match && { word: match[0], start: match.index, end: match.index + match[0].length };
}

/** The first word starting with "/" at or after an offset. Every key asks, so a long prompt is not split into words. */
export function slashWordFrom(text: string, from: number): WordPosition | null {
  for (let at = text.indexOf("/", from); at !== -1; at = text.indexOf("/", at + 1)) {
    if (at === 0 || /\s/.test(text[at - 1])) return wordFrom(text, at);
  }
  return null;
}
