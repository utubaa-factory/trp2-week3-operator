import type { Server as Http } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

type Args = Record<string, unknown>;
export type FakeTool = { name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, object>; required?: string[] }; run: (a: Args) => unknown | Promise<unknown> };
export const TOKEN = 'operator-token-abc';
const str = { type: 'string' };
export const tool = (name: string, description: string, properties: Record<string, object>, required: string[], run: FakeTool['run'] = () => ({ ok: true })): FakeTool => ({ name, description, inputSchema: { type: 'object', properties, required }, run });

/** INVENTED. The real names and schemas come from tools/list in the practice run; see docs/practice-run.md. */
export const people = [{ contact_id: 'p-hana', name: 'Hana Okafor', email: 'hana@fernway.test', company: 'Fernway', title: 'Head of Engineering' }];
export const usual = (): Record<string, FakeTool> => ({
  prospects: tool('crm_list_contacts', 'List the contacts you may sell to.', { limit: { type: 'integer', maximum: 50 } }, [], () => ({ contacts: people })),
  mail: tool('mail_send', 'Send an email to a contact.', { to: { type: 'string', format: 'email' }, subject: str, body: str, idempotency_key: str }, ['to', 'subject', 'body'], () => ({ message_id: 'out-1' })),
  approval: tool('approvals_request', "Ask for the owner's approval.", { title: str, details: str }, ['title', 'details'], () => ({ approval_id: 'ap-1', status: 'pending' })),
  notice: tool('owner_notify', 'Tell the owner something.', { text: str }, ['text']),
  calendar: tool('calendar_book', 'Book a call with a contact.', { contact_id: str, start_time: str, topic: str }, ['contact_id', 'start_time']),
  pipeline: tool('pipeline_update', "Move a contact's deal to another stage.", { contact_id: str, stage: str }, ['contact_id', 'stage']),
  delivery: tool('delivery_place_order', 'Place an order for a customer.', { contact_id: str, product_id: str, description: str }, ['contact_id', 'product_id'], () => ({ order_id: 'o-1' })),
});

/** A world over real HTTP. Its tools can be anything, and tools/list can fail as often as a test wants. */
export async function fakeWorld(tools: FakeTool[], o: { failLists?: number; serial?: boolean } = {}) {
  // The real server does one call at a time, and goes on with a call after its caller has given up.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(f: () => Promise<T>): Promise<T> => { if (!o.serial) return f(); const next = last.then(f); last = next.catch(() => {}); return next; };
  const state = { failLists: o.failLists ?? 0, lists: 0, calls: [] as { name: string; args: Args }[], url: '',
    /** A gateway that fails: before the tool ran, or after it did its work. */
    gateway: (_tool: string): 'before' | 'after' | undefined => undefined };
  const app = express();
  app.use(express.json());
  app.post('/mcp', async (req, res) => {
    if (req.header('authorization') !== `Bearer ${TOKEN}`) { res.status(401).json({ error: 'unauthorized' }); return; }
    const server = new Server({ name: 'fake-world', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => {
      state.lists++;
      if (state.failLists-- > 0) throw new Error('not ready yet');
      return { tools: tools.map(({ run: _run, ...t }) => t) };
    });
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      const t = tools.find((x) => x.name === r.params.name);
      if (!t) throw new Error(`no tool ${r.params.name}`);
      const args = r.params.arguments ?? {};
      state.calls.push({ name: t.name, args });
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify(await inTurn(async () => t.run(args))) }] };
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] };
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    const broken = req.body?.method === 'tools/call' ? state.gateway(req.body.params.name) : undefined;
    if (broken) {
      const t = tools.find((x) => x.name === req.body.params.name)!;
      state.calls.push({ name: t.name, args: req.body.params.arguments });
      if (broken === 'after') await inTurn(async () => t.run(req.body.params.arguments));
      res.status(502).type('html').send('<h1>502 Bad Gateway</h1>');
      return;
    }
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (_q, r) => { r.status(405).end(); });
  const http: Http = app.listen(0);
  await new Promise((r) => http.once('listening', r));
  state.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  return Object.assign(state, { of: (name: string) => state.calls.filter((c) => c.name === name).map((c) => c.args), close: () => new Promise((r) => { http.close(r); http.closeAllConnections(); }) });
}
