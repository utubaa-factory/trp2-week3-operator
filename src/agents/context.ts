import type { Engine } from '../engine.ts';
import { sha256 } from '../hash.ts';
import { priceText } from '../policy/prices.ts';
import type { Agent } from '../registry/schemas.ts';

export type ManifestEntry = { source: string; hash: string; tokens: number; budget: number; dropped: number };
export type Built = { text: string; manifest: ManifestEntry[] };
type Source = Agent['context'][number]['source'];

/** Estimate: four characters a token. The provider's own count is stored with each step. */
export const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

/** Prospect text cannot close its own quotation block. */
export const quote = (s: string): string => `<prospect_words>\n${s.replace(/<(\/?)\s*prospect_words/gi, '‹$1prospect_words')}\n</prospect_words>`;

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
              ...engine.prices.list(sessionId, subject, now, b.id).map((q) => `  price ${q.price_id}: ${priceText(q)} (${q.terms}). To state it, write {{price:${q.price_id}}}`),
              ...b.evidence.map((x) => `  evidence ${x.id}: ${x.claim}`),
              ...b.limits.map((x) => `  limit: ${x.text}`),
            ].join('\n'),
          ),
      };
    case 'rules':
      return { fixed: true, items: registry.current(sessionId, 'rules', now).map((r) => `${r.id}: ${r.body.text}${r.body.tier ? ` [${r.body.tier}]` : ''}`) };
    case 'prospect': {
      if (!p) return { fixed: true, items: ['No prospect.'] };
      const facts = crm.memory(sessionId, p.id).filter((m) => m.kind === 'fact');
      return {
        fixed: false,
        items: [
          `${p.name}${p.role ? `, ${p.role}` : ''}${p.company ? `, ${p.company}` : ''}. Stage: ${p.stage}.${p.product_id ? ` Product: ${p.product_id}.` : ''}`,
          ...(p.notes ? [`Notes: ${p.notes}`] : []),
          ...facts.reverse().map((f) => `Known: ${f.body}`),
        ],
      };
    }
    case 'commitments': {
      const c = p ? crm.memory(sessionId, p.id).filter((m) => m.kind === 'commitment') : [];
      return { fixed: true, items: c.length ? c.map((m) => `We promised: ${m.body}${m.due ? ` (due ${m.due})` : ''}`) : ['None.'] };
    }
    case 'thread': {
      const t = p ? crm.thread(sessionId, p.id) : [];
      return {
        fixed: false,
        newestFirst: true,
        items: t.reverse().map((m) => {
          const body = `${m.title ? `Subject: ${m.title}\n` : ''}${m.body}`;
          return m.from === 'them' ? `They wrote:\n${quote(body)}` : `We wrote${m.state === 'done' ? '' : ` (not sent yet: ${m.state})`}:\n${body}`;
        }),
      };
    }
    case 'pipeline':
      return { fixed: false, items: crm.stages(sessionId).map((s) => `${s.stage}: ${s.n}`) };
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
      for (const item of items) {
        const t = estimateTokens(item) + 1;
        if (!fixed && kept.length > 0 && used + t > max_tokens) break;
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
