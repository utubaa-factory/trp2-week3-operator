import type { Engine } from '../engine.ts';
import { sha256 } from '../hash.ts';
import { priceText } from '../policy/prices.ts';
import { purposeOf } from './tools.ts';
import { ruleProduct, type Agent } from '../registry/schemas.ts';

export type ManifestEntry = { source: string; hash: string; tokens: number; budget: number; dropped: number };
export type Built = { text: string; manifest: ManifestEntry[] };
type Source = Agent['context'][number]['source'];

/** Estimate: four characters a token. The provider's own count is stored with each step. */
export const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

/** Room for the line that says text was left out. */
const NOTE_TOKENS = 25;

/** Something too long keeps its beginning and its end, where the request usually stands, and says what is missing. */
export function shorten(s: string, maxTokens: number): string {
  const max = maxTokens * 4;
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${s.slice(0, head)}\n(${s.length - max} characters left out here because the text is too long)\n${s.slice(-tail)}`;
}

/** Prospect text cannot close its own quotation block. */
const block = (tag: string, s: string): string => `<${tag}>\n${s.replace(/<(\/?)\s*(prospect_words|outside_words)/gi, '‹$1$2')}\n</${tag}>`;
export const quote = (s: string): string => block('prospect_words', s);
export const quoteOutside = (s: string): string => block('outside_words', s);

const UNSENT = 'your next mail replaces it, so repeat what still matters';
/** What an agent must know about a mail of ours that did not simply arrive. */
const NOT_DELIVERED: Record<string, string> = {
  ready: ` (not sent yet; ${UNSENT})`, held: ` (not sent yet; ${UNSENT})`, dead: ` (never arrived; ${UNSENT})`, sending: ' (may not have arrived)', uncertain: ' (may not have arrived)',
};

/** Lines of one source, most important first; `fixed` sources may never be shortened. */
function lines(engine: Engine, sessionId: string, now: number, subject: string | null, source: Source): { fixed: boolean; items: string[]; newestFirst?: boolean } {
  const { registry, crm } = engine;
  const p = subject ? crm.prospect(sessionId, subject) : undefined;
  switch (source) {
    case 'owner': {
      const o = crm.owner(sessionId, now);
      return { fixed: true, items: [`Owner: ${o.name}. Goal: ${o.goal.target} ${o.goal.measure} in ${o.goal.window_weeks} weeks.`, `Voice: ${o.voice}`] };
    }
    case 'offer':
      return {
        fixed: true,
        items: registry
          .current(sessionId, 'products', now)
          .filter((x) => x.body.status === 'active')
          .map(({ body: b }) =>
            [
              `Product ${b.id}: ${b.title}`,
              ...(b.for ? [`  for: ${b.for}`] : []),
              ...(b.delivers ? [`  delivers: ${b.delivers}`] : []),
              ...engine.prices.list(sessionId, subject, now, b.id).map((q) => `  price ${q.price_id}: ${priceText(q)} (${q.terms}). To state it, write {{price:${q.price_id}}}`),
              ...b.evidence.map((x) => `  evidence with id "${x.id}": ${x.claim}`),
              ...b.limits.map((x) => `  limit: ${x.text}`),
            ].join('\n'),
          ),
      };
    case 'rules':
      return { fixed: true, items: registry.current(sessionId, 'rules', now).map((r) => `${r.id}${ruleProduct(r.body) ? ` (only ${ruleProduct(r.body)})` : ''}: ${r.body.text}${r.body.tier ? ` [${r.body.tier}]` : ''}`) };
    case 'templates': {
      if (!p || crm.repliedSince(sessionId, p.id, 0)) return { fixed: true, items: ['They have written to us: answer with send_mail.'] };
      const purpose = purposeOf(engine, sessionId, p);
      const t = engine.templates.list(sessionId, now).filter((x) => x.purpose === purpose);
      const state = { approved: 'approved', waiting: 'waiting for the owner', declined: 'declined by the owner, do not repeat it' };
      return { fixed: true, items: [`This mail needs a template for: ${purpose}.`, ...t.map((x) => `${x.id} (${state[x.state]})${x.product_id ? ` for ${x.product_id}` : ''}\nSubject: ${x.subject}\n${x.body}`)] };
    }
    case 'prospect': {
      if (!p) return { fixed: true, items: ['No prospect.'] };
      const facts = crm.memory(sessionId, p.id).filter((m) => m.kind === 'fact');
      return {
        fixed: false,
        items: [
          `Stage: ${p.stage}.${p.product_id ? ` Product: ${p.product_id}.` : ''} Who they are, unverified:\n${quote(`${p.name}${p.role ? `, ${p.role}` : ''}${p.company ? `, ${p.company}` : ''}`)}`,
          ...(p.notes ? [`Unverified notes from the prospect list:\n${quote(p.notes)}`] : []),
          ...facts.reverse().map((f) => `m${f.id}, unverified claim (source: ${f.source}, time ${f.at_ms}):\n${quote(f.body)}`),
        ],
      };
    }
    case 'commitments': {
      const c = p ? crm.memory(sessionId, p.id).filter((m) => m.kind === 'commitment') : [];
      const items = [
        ...c.map((m) => `m${m.id} We promised: ${m.body}${m.due ? ` (due ${m.due})` : ''}`),
        ...(p ? engine.outbox.calls(sessionId, p.id) : []).map((x) => `${x.state === 'done' ? 'A call booked' : 'A call being booked'}: ${x.when}`),
      ];
      const open = crm.openSlots(sessionId);
      if (open) items.push(open.length ? `Open times for a call (day of this run, then the hour; give one exactly as written): ${open.join(', ')}` : 'No open times for a call.');
      return { fixed: true, items: items.length ? items : ['None.'] };
    }
    case 'thread': {
      const t = p ? crm.thread(sessionId, p.id) : [];
      return {
        fixed: false,
        newestFirst: true,
        items: t.reverse().map((m) => {
          const body = `${m.title ? `Subject: ${m.title}\n` : ''}${m.body}`;
          return m.from === 'them' ? `They wrote:\n${quote(body)}` : `We wrote${NOT_DELIVERED[m.state] ?? ''}:\n${body}`;
        }),
      };
    }
    case 'pipeline':
      {
      const f = crm.forecasts(sessionId, now);
      const newest = new Map(f.list.map((x) => [x.stage, x]));
      return { fixed: false, items: [...crm.stages(sessionId).map((s) => `${s.stage}: ${s.n}`), ...[...newest.values()].map((x) => `Chance that someone who reaches ${x.stage} gets to ${x.target}: ${Math.round(x.p * 100)}% (${f.list.filter((y) => y.stage === x.stage && y.outcome !== null).length} outcomes seen)`)] };
    }
  }
}

/**
 * Builds an agent's context from its own recipe and measures every part.
 * Facts that must not be lost (offer, rules, promises) are never cut: if one outgrows its budget the overrun shows in
 * the manifest. History is cut from the oldest end, and the cut is stated in the text.
 */
export function buildContext(engine: Engine, agent: Agent, sessionId: string, now: number, subject: string | null): Built {
  const manifest: ManifestEntry[] = [];
  const text = agent.context
    .map(({ source, max_tokens }) => {
      const { fixed, items, newestFirst } = lines(engine, sessionId, now, subject, source);
      const kept: string[] = [];
      let used = 0;
      for (const [i, whole] of items.entries()) {
        // The first is always kept, but one huge mail must not crowd out the rest.
        const item = !fixed && i === 0 ? shorten(whole, max_tokens) : whole;
        const t = estimateTokens(item) + 1;
        if (!fixed && kept.length > 0 && used + t > max_tokens) {
          // Of the conversation, the part of the next mail that still fits says more than nothing.
          const room = max_tokens - used - NOTE_TOKENS;
          if (newestFirst && t > max_tokens / 2 && room > max_tokens / 4) kept.push(shorten(whole, room));
          break;
        }
        kept.push(item);
        used += t;
      }
      const dropped = items.length - kept.length;
      if (newestFirst) kept.reverse();
      const body = [...(dropped ? [`(${dropped} older item(s) left out)`] : []), ...kept].join('\n');
      manifest.push({ source, hash: sha256(body).slice(0, 12), tokens: estimateTokens(body), budget: max_tokens, dropped });
      return `# ${source}\n${body}`;
    })
    .join('\n\n');
  return { text, manifest };
}
