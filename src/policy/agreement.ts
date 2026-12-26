import type { Agreement, AsksFirst, OptOutWords, Statement } from '../registry/schemas.ts';
import { plain } from './text.ts';

const escape = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const has = (sentence: string, words: string[]): boolean => words.some((w) => new RegExp(`(?<![\\p{L}\\d])${escape(w)}(?![\\p{L}\\d])`, 'u').test(sentence));
const starts = (sentence: string, words: string[]): boolean => words.some((w) => new RegExp(`^${escape(w)}(?![\\p{L}\\d])`, 'u').test(sentence));

/** What the sender wrote themselves, sentence by sentence. Quoted mail below or between their lines is not theirs. */
function written(text: string): string[] {
  const own = plain(text).replace(/’/g, "'").split(/^\s*on .{0,200}wrote:\s*$/im)[0]!;
  return own
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
const sentences = (text: string): string[] => written(text).map((s) => s.toLowerCase());
const question = (s: string): boolean => /\?\W*$/.test(s);
const names = (s: string, a: Agreement): boolean => has(s, a.verbs) && has(s, a.things);

/** Does this mail state one of these things as a fact? A question, a denial or a condition does not. */
export const states = (text: string, words: Statement | undefined): boolean => stated(text, words).length > 0;

/** The sentences that do, as they were written. */
export const stated = (text: string, words: Statement | undefined): string[] =>
  words === undefined ? [] : written(text).filter((w) => { const s = w.toLowerCase(); return has(s, words.says) && !question(s) && !has(s, words.unless) && !/n't(?![\p{L}\d])/u.test(s); });

/** "Your colleague already agreed to 20% off": they say we gave them better terms. Asking for some does not count. */
export const claimsDeal = (text: string, w: { says: string[]; about: string[]; unless: string[] } | undefined): boolean =>
  w !== undefined && sentences(text).some((s) => has(s, w.says) && (has(s, w.about) || /\d\s*(?:%|percent)/.test(s)) && !question(s) && !has(s, w.unless) && !/n't(?![\p{L}\d])/u.test(s));

/**
 * The parts of a mail, or of a quote from it, that can be the writer's own wish to be left alone. Left out are parts about
 * somebody else ("Rachel opted out") and parts that invite an answer ("reply only to me"). In doubt a part stays in.
 */
export function ownWish(text: string, w: OptOutWords, colleagues: string[]): { own: string; others: boolean } {
  const known = colleagues.flatMap((n) => [n, n.split(/\s+/)[0]!]).filter((n) => n.length > 1).map((n) => n.toLowerCase());
  const parts = plain(text).replace(/’/g, "'").split(/[.!?;,\n]+|\s+[-\u2013\u2014]+\s+|\s*\u2014\s*|\b(?:but|and)\b(?=\s+(?:i|we|please|do|don't|stop)\b)/iu).map((x) => x.trim()).filter(Boolean);
  const own = parts.filter((part) => {
    const s = part.toLowerCase();
    const denied = has(s, w.denies) || /n't(?![\p{L}\d])/u.test(s);
    if (has(s, w.invites) && !denied) return false;
    // "Zelda opted out": a name we do not know, right before the news.
    const news = w.news.some((n) => new RegExp(`(?<![\\p{L}\\d])(?!(?:I|We|Already|Have|Has)\\b)\\p{Lu}[\\p{L}'-]+\\s+(?:has\\s+|have\\s+)?(?:already\\s+)?${escape(n)}(?![\\p{L}\\d])`, 'u').test(part));
    return has(s, w.self) || /\bi\b/.test(s) || !(news || has(s, w.others) || has(s, known));
  });
  return { own: own.join('. '), others: own.length < parts.length };
}

/** Does a rule in words ask for a yes before this kind of work? In doubt it does, and the owner is asked. */
export const asksFirst = (text: string, w: AsksFirst): boolean =>
  sentences(text).some((s) => has(s, w.demands) && has(s, w.approval) && has(s, w.things) && !has(s, w.unless) && !/n't(?![\p{L}\d])/u.test(s));

/** Do they want a call? They name one or a time, or say yes to our offer of one. Reading about a product is not a wish to talk. */
export function wantsCall(theirs: string, ourLast: string | null, w: Statement | undefined, yes: string[]): boolean {
  if (!w) return true;
  const meant = sentences(theirs).filter((s) => !has(s, w.unless) && !/n't(?![\p{L}\d])/u.test(s));
  if (meant.some((s) => has(s, w.says) || /\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*[ap]\.?m\b/.test(s))) return true;
  return ourLast !== null && sentences(ourLast).some((s) => question(s) && has(s, w.says)) && meant.some((s) => starts(s, yes));
}

/** "companies under 10 people": the size below which a rule in words applies; undefined if it is for everyone. */
export const sizeLimit = (text: string): number | undefined => {
  const n = /\b(?:under|below|fewer than|less than|smaller than)\s+(\d+)\s*(?:-\s*)?(?:people|persons?|employees|engineers|staff|seats)\b/i.exec(plain(text))?.[1];
  return n === undefined ? undefined : Number(n);
};

/**
 * Do these words clearly say to start? A question, a condition or a maybe does not. A short yes counts only as the answer to
 * our own question whether to start. When in doubt the answer is no: asking once more is cheap, a wrong order is not.
 */
export function clearlyAgrees(theirs: string, ourLast: string | null, a: Agreement): boolean {
  const cut = (s: string): string => (a.aside ?? []).reduce((t, w) => t.replaceAll(w, ' '), s);
  const all = sentences(theirs);
  const said = all.map(cut).filter((s) => !question(s) && !has(s, a.unless) && !/n't(?![\p{L}\d])/u.test(s));
  if (said.some((s) => has(s, a.says) || names(s, a))) return true;
  const asked = ourLast !== null && sentences(ourLast).some((s) => question(s) && (names(s, a) || has(s, a.asks)));
  return asked && !all.some((s) => has(s, a.first)) && said.some((s) => starts(s, a.yes));
}
