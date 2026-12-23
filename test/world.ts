import { team } from '../src/agents/team.ts';
import { NotSent } from '../src/engine.ts';
import type { Model } from '../src/model/model.ts';
import type { ActionInput } from '../src/policy/gate.ts';
import { S, setup } from './helpers.ts';

export type Call = [string, Record<string, unknown>];
export const nothing: Call[] = [['no_action', { why: 'nothing to do' }]];
/** Everything goes through the real team, engine and gate; only the model's answers and the outside services are scripted. */
export function world(answer: (agent: string, trigger: string) => Call[] = () => nothing) {
  const model: Model = {
    generate: async (_r, req) => {
      const c = String(req.messages[0]!.content);
      contexts.push(c);
      return { model: 'scripted', text: '', inputTokens: 1, outputTokens: 1, listUsd: 0, messages: [], toolCalls: answer(req.agent, c.slice(c.indexOf('# trigger'))).map(([name, input], i) => ({ id: `c${i}`, name, input })) };
    },
  };
  const contexts: string[] = [];
  const sent: ActionInput[] = [];
  const net = { mailDown: false };
  const service = { idempotent: true, send: async ({ action }: { action: ActionInput }) => { if (action.kind === 'send_mail' && net.mailDown) throw new NotSent('down'); sent.push(action); return {}; } };
  const { engine, clock } = setup({ handler: team(model), services: { mail: service, approvals: service, delivery: service, pipeline: service, calendar: service } });
  let n = 0;
  const drain = async () => { for (let i = 0; i < 3; i++) { await engine.drain(); clock.now += 61_000; } };
  const event = async (body: Record<string, unknown>) => { engine.events.ingest(S, `e${++n}`, body, n, { hold: body.type === 'owner_message' ? '*' : null }); await drain(); };
  const of = (kind: string) => sent.filter((a) => a.kind === kind);
  const requests = () => of('request_approval').map((a) => a.payload as { ref: string; action: ActionInput });
  return {
    engine, clock, net, sent, contexts, drain, event, requests,
    mails: () => of('send_mail').map((a) => String(a.payload!.body)),
    calls: () => of('book_call'),
    stage: () => engine.crm.prospect(S, 'hana')!.stage,
    orders: () => of('place_order'),
    notes: () => JSON.stringify(of('notify_owner')),
    owner: (ref: string, approve: boolean) => event({ type: 'owner_decision', ref, approve }),
    prospect: (more: Record<string, unknown> = {}) => event({ type: 'prospect_added', prospect: { id: 'hana', name: 'Hana', email: 'hana@fernway.test', company: 'Fernway', ...more } }),
    writes: (body: string) => event({ type: 'mail_received', from: 'hana@fernway.test', body }),
  };
}
