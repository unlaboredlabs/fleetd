/** Letters without case, as a search compares them. */
export const fold = (text: string): string => text.toLowerCase();

/** Where `words` is in `text`. */
export const marksOf = (text: string, words: string): Array<[number, number]> => {
  const at = fold(text).indexOf(fold(words));
  return at < 0 ? [] : [[at, at + words.length]];
};
