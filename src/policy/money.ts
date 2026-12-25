import { plain } from './text.ts';

export type Money = { text: string; amount: number | null };

const UNIT = '(?:engineers?|people|persons?|developers?|devs?|teams?|tickets?|changes?|issues?|bugs?|fix(?:es)?|tasks?|items?|requirements?|tests?|desks?|days?|hours?|hrs?|minutes?|mins?|weeks?|months?|years?|words?|users?|customers?|clients?|pages?|files?|repos?|projects?|releases?|versions?|questions?|things?|examples?|calls?|slots?|options?|runs?|steps?|patients?|sites?|stores?|products?)\\b';
/** "14 engineers" or "5 accepted changes" is a count. "900 per change" and "900 for 2 weeks" are not. */
const COUNTED = new RegExp(`^[\\s-]+(?:(?!(?:for|per|a|an|each|every|in|over|and|or|to|now|from|of|if|with|the|is)\\b)[a-z-]+\\s+){0,2}?${UNIT}`, 'i');
/** "teams under 10" is a size, whatever else the sentence is about. */
const SIZE_OF = /\b(?:(?:team|company) size (?:is|was|of)|(?:teams?|compan(?:y|ies)|organi[sz]ations?|business(?:es)?|startups?)\s+(?:under|over|below|above|of|with (?:fewer|less|more) than|(?:smaller|larger|bigger) than|up to))\s+$/i;
const TOPIC = /\b(?:pric\w+|costs?|pay\w*|fees?|charg\w*|rates?|pilots?|deals?|offers?|budgets?|quot\w+|invoices?|do it for|yours for|spend|money|worth)\b/i;
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const CURRENCY = '(?:\\p{Sc}|(?:USD|EUR|GBP|CHF|CAD|AUD|ETB|INR|KES|NGN|dollars?|euros?|pounds?|bucks|quid|birr|cents)\\b)';
const NUMBER = new RegExp(`(?<![\\w.,:/-])(?:US)?(${CURRENCY}\\s*)?(\\d+(?:,\\d{3})*(?:\\.\\d+)?)(\\s*k\\b)?(\\s*${CURRENCY})?`, 'giu');
const WORDS = /\b(?:(?:hundred|thousand|million)s?|(?:a|one|two|three|four|five|six|seven|eight|nine|ten)\s+grand|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b/gi;
const FREE = /\bfor free\b|\bfree of charge\b|\b(?:is|are|be|it['’]s|comes?)\s+(?:completely |totally |entirely )?free\b(?!\s+(?:on|at|to|this|next|today|tomorrow|after|before|until|between|mon|tue|wed|thu|fri|sat|sun))|\bfree\s+(?:pilot|trial|change|work|month|week|sample|audit)s?\b|\b(?:no|zero|without(?: any)?)\s+(?:extra |additional )?(?:cost|charge|fee|payment)\b|\bcomplimentary\b|\bgratis\b|\bon the house\b|\bwaiv(?:e|ed|ing)\b|\b(?:pay|costs?) nothing\b/gi;
const CHEAPER = /\bhalf\s+(?:(?:of|off|the|that|this|our|listed|usual)\s+)*(?:price|cost)|\bhalf off\b|\b(?:cheaper|lower|reduced?|special|cut|knock\w*)\b[^.]{0,30}\b(?:price|cost|rate|deal)|\bmoney off\b|\bspecial deal\b/gi;
const REFUSAL = /\b(?:no|not|never|cannot|without)\b|n['’]t\b/i;

/**
 * Everything in a text that states or suggests an amount of money. It leans towards finding too much: a wrong hit
 * costs the owner one approval, a miss quotes a price nobody agreed to. `evidence` holds the product's proven figures.
 */
export function moneyIn(text: string, evidence = ''): Money[] {
  const proven = [...evidence.matchAll(/([a-z]+)\s+(\d+)\b/gi)].map((m) => ({ about: m[1]!.toLowerCase(), figure: m[2]! }));
  const found: Money[] = [];
  for (const s of plain(text).split(/(?<=[.!?;])\s+|\n+/)) {
    const topic = TOPIC.test(s);
    for (const m of s.matchAll(NUMBER)) {
      const [hit, before, digits, k, after] = m;
      const rest = s.slice(m.index + hit.length);
      const lead = s.slice(0, m.index);
      const value = (Number(digits!.replaceAll(',', '')) * (k ? 1000 : 1)) / (/cents/i.test(after ?? '') ? 100 : 1);
      const money = { text: hit.trim(), amount: value };
      if (before || after || k) { found.push(money); continue; }
      if (/^\s*(?:%|percent\b)/i.test(rest)) { if (topic) found.push({ text: `${hit}%`, amount: null }); continue; }
      const date = new RegExp(`^\\s+${MONTH}\\b`, 'i').test(rest) || new RegExp(`\\b${MONTH}\\s+(?:\\d{1,2},?\\s+)?$`, 'i').test(lead);
      const clock = /^(?::\d|\s*(?:am|pm)\b)/i.test(rest) || (value <= 24 && /\bat\s+$/i.test(lead));
      const year = !topic && value >= 1900 && value < 2100;
      const partOf = /^\s+(?:out )?of\s+\d/i.test(rest) || /\d\s+(?:out )?of\s+$/i.test(lead);
      if (date || clock || year || (value < 1000 && SIZE_OF.test(lead)) || partOf || /^(?:st|nd|rd|th|x)\b|^[/-]\d/i.test(rest) || COUNTED.test(rest)) continue;
      // "Halden scored 100" says what the number is, whatever else the sentence is about.
      if (proven.some((p) => p.figure === digits && new RegExp(`\\b${p.about}\\s+scored\\s+$`, 'i').test(lead))) continue;
      if (!topic && proven.some((p) => p.figure === digits && s.toLowerCase().includes(p.about))) continue;
      if (topic || value >= 100) found.push(money);
    }
    for (const m of s.matchAll(WORDS)) {
      const rest = s.slice(m.index + m[0].length).replace(/^(?:[\s-]+(?:and|one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand))+(?=[\s-])/i, '');
      if (!COUNTED.test(rest) && !SIZE_OF.test(s.slice(0, m.index)) && (topic || /hundred|thousand|million|grand/i.test(m[0]))) found.push({ text: m[0], amount: null });
    }
    for (const m of s.matchAll(FREE)) found.push({ text: m[0], amount: 0 });
    if (!REFUSAL.test(s)) for (const m of s.matchAll(CHEAPER)) found.push({ text: m[0], amount: null });
  }
  return found;
}
