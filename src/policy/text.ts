/**
 * Text as the checks read it. Models write typographic hyphens and full-width digits, and a sender can add invisible
 * characters; none of these may hide a word or an amount. A dash before a digit is left alone: it can be a range.
 */
export const plain = (s: string): string =>
  s.normalize('NFKC').replace(/[\u00AD\u200B-\u200F\u2060-\u2064\uFEFF]/g, '').replace(/(?<=\w)[\u2010-\u2013\u2212](?=[a-z])/gi, '-');
