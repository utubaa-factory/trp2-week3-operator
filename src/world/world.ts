import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { NotSent, NoTool, Refused, type Engine, type Service } from '../engine.ts';
import { virtualMs } from '../frontdoor/events.ts';
import type { Action, ActionInput } from '../policy/gate.ts';
import type { WorldNeeds } from '../registry/schemas.ts';
import { tx, type Db } from '../store/db.ts';
import { dataOf, errorOf, idsIn, nextPage, peopleIn } from './answers.ts';
import { fill, matchTools, type Fit, type Match } from './match.ts';

type Json = Record<string, unknown>;
type Log = (msg: string, extra?: Json) => void;
type SendInput = Parameters<Service['send']>[0];
const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const PEOPLE = 'prospects';
const CALL_MS = 25_000;
const MAX_RETRY_MS = 30_000;
const MAX_PAGES = 50;

/**
 * The outside world of one run: its tools are unknown until the run starts, so they are read, matched to what our
 * actions need, and stored with the run. Nothing is written before that has worked, after a stop, or once the token has expired.
 */
export class World {
  private engine!: Engine;
  private readonly clients = new Map<string, Promise<Client>>();
  private readonly loops = new Map<string, Promise<void>>();
  private readonly closing = new AbortController();
  private readonly log: Log;

  constructor(private readonly db: Db, private readonly o: { log?: Log; retryMs?: number } = {}) {
    this.log = o.log ?? (() => {});
  }
  attach(engine: Engine): void { this.engine = engine; }

  private access(id: string): { url?: string; token?: string; expires: number } {
    const row = this.db.prepare('SELECT envelope FROM session WHERE id=?').get(id) as { envelope: string } | undefined;
    const w = ((JSON.parse(row?.envelope ?? '{}') as Json).world ?? {}) as Json;
    const at = virtualMs(w.expires_at);
    return {
      url: typeof w.mcp_url === 'string' ? w.mcp_url : undefined,
      token: typeof w.operator_token === 'string' ? w.operator_token : undefined,
      expires: at === null ? Infinity : at < 1e11 ? at * 1000 : at, // seconds or milliseconds
    };
  }
  /** May this run still use its token? */
  private open_(id: string): boolean {
    return this.engine.sessions.get(id)?.state === 'running' && Date.now() < this.access(id).expires;
  }
  private matches(id: string): Record<string, Match> | undefined {
    const row = this.db.prepare('SELECT matches FROM world_run WHERE session_id=?').get(id) as { matches: string } | undefined;
    return row && (JSON.parse(row.matches) as Record<string, Match>);
  }
  ready(id: string): boolean {
    return this.matches(id) !== undefined && this.open_(id);
  }

  /** Starts, or after a restart continues, learning this run's world in the background. */
  open(id: string): void {
    if (this.loops.has(id)) return;
    this.loops.set(id, this.learn(id).catch((e) => this.log('world failed', { run: id, error: text(e) })));
  }
  /** Resolves when there is nothing more to learn about this run's world. */
  async settled(id: string): Promise<void> { await this.loops.get(id); }
  async close(): Promise<void> {
    this.closing.abort();
    await Promise.all(this.loops.values());
    for (const c of this.clients.values()) await c.then((x) => x.close(), () => {});
  }

  /** Repeats a read until it works or the run is over. */
  private async insist(id: string, what: string, read: () => Promise<void>): Promise<boolean> {
    for (let wait = this.o.retryMs ?? 500; this.open_(id) && !this.closing.signal.aborted; wait = Math.min(wait * 2, MAX_RETRY_MS)) {
      try {
        await read();
        return true;
      } catch (e) {
        this.log(`${what} failed`, { run: id, error: text(e), again_in_ms: wait });
        await new Promise<void>((r) => {
          const t = setTimeout(r, wait);
          this.closing.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
        });
      }
    }
    return false;
  }

  private async learn(id: string): Promise<void> {
    if (!this.matches(id) && !(await this.insist(id, 'tools/list', () => this.readTools(id)))) return;
    const m = this.matches(id)![PEOPLE];
    if (m?.fits.length) await this.insist(id, 'reading prospects', () => this.readPeople(id, m.fits));
  }

  private async readTools(id: string): Promise<void> {
    const client = await this.client(id);
    const tools: { name: string; description?: string; inputSchema: Json; annotations?: { readOnlyHint?: boolean } }[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.ask(id, client.request({ method: 'tools/list', params: cursor ? { cursor } : {} }, ListToolsResultSchema, { timeout: CALL_MS }));
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    const found = matchTools(this.needs(id), tools.map((t) => ({ name: t.name, description: t.description ?? '', input_schema: t.inputSchema, read_only: t.annotations?.readOnlyHint })));
    const missing = Object.entries(found).flatMap(([need, m]) => (m.why ? [`${need}: ${m.why}`] : []));
    tx(this.db, () => {
      for (const t of tools) this.db.prepare('INSERT OR REPLACE INTO world_tool (session_id, name, description, input_schema, read_only) VALUES (?,?,?,?,?)').run(id, t.name, t.description ?? '', JSON.stringify(t.inputSchema), t.annotations?.readOnlyHint === undefined ? null : Number(t.annotations.readOnlyHint));
      this.db.prepare('INSERT INTO world_run (session_id, matches) VALUES (?,?)').run(id, JSON.stringify(found));
      if (missing.length && found[this.needs(id).actions.notify_owner ?? '']?.fits.length)
        this.engine.outbox.enqueue(id, { kind: 'notify_owner', subject: 'owner', step: 'world/missing', payload: { note: `I found no tool for some of my work, so I will not do it: ${missing.join('. ')}` } }, null);
    });
    this.log('world tools', { run: id, tools: tools.map((t) => t.name), matched: Object.fromEntries(Object.entries(found).map(([n, m]) => [n, m.fits.map((f) => f.tool)])), missing });
  }

  /** No event names the prospects, so they are read here. Each becomes an event with its own id, so reading twice adds nobody twice. */
  private async readPeople(id: string, fits: Fit[]): Promise<void> {
    let failed: unknown;
    for (const fit of fits) {
      const found = new Map<string, ReturnType<typeof peopleIn>[number]>();
      try {
        let cursor: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const schema = this.schema(id, fit.tool);
          const args = fill(fit, schema, (fact, p) => (fact === 'cursor' ? cursor : fact === 'limit' ? Math.min(100, Number(((schema.properties as Record<string, Json>)[p] ?? {}).maximum ?? 100)) : undefined));
          const bad = this.invalid(schema, args);
          if (bad) throw new Error(bad);
          const r = await this.call(id, fit.tool, args);
          const error = errorOf(r);
          if (error) throw new Error(error);
          for (const x of peopleIn(dataOf(r))) found.set(x.id, x);
          cursor = nextPage(dataOf(r));
          if (!cursor || !Object.values(fit.args).includes('cursor')) break;
        }
      } catch (e) { failed = e; continue; }
      if (!found.size) continue;
      if (this.open_(id)) for (const p of found.values()) {
        this.db.prepare('INSERT OR REPLACE INTO world_person (session_id, email, id) VALUES (?,?,?)').run(id, p.email.trim().toLowerCase(), p.id);
        this.engine.events.ingest(id, `prospect/${p.id}`, { type: 'prospect_added', prospect: p }, null);
      }
      this.log('prospects', { run: id, tool: fit.tool, found: found.size });
      return;
    }
    if (failed) throw failed;
    this.log('prospects', { run: id, found: 0 });
  }

  /** One service per name in the action registry; what it calls is decided by the action's need. */
  services(): Record<string, Service> {
    const service: Service = { idempotent: false, send: (i) => this.send(i), repeats: (id, kind) => Object.values(this.fitFor(id, kind)?.args ?? {}).includes('key') };
    // The owner delivers these themselves, so the order reaches them as a note. Without a way to tell them it counts as not sent.
    const handoff: Service = {
      idempotent: false,
      repeats: (id) => service.repeats!(id, 'notify_owner'),
      send: async (i) => {
        const a = i.action as Action;
        const p = this.engine.crm.prospect(i.sessionId, a.subject);
        const note = `Order for you to deliver: ${a.product_id} for ${p?.name ?? a.subject}${p?.company ? `, ${p.company}` : ''}${p?.email ? ` (${p.email})` : ''}. ${String(a.payload.request)}`;
        try {
          return await this.send({ ...i, action: { kind: 'notify_owner', subject: a.subject, step: a.step, payload: { note } } });
        } catch (e) {
          throw e instanceof NoTool ? new Refused(`I have no way to hand this order to you: ${e.message}`) : e;
        }
      },
    };
    return { ...Object.fromEntries(['mail', 'calendar', 'pipeline', 'delivery', 'approvals'].map((n) => [n, service])), handoff };
  }

  private async send({ sessionId: id, idemKey, action, signal, still }: SendInput): Promise<unknown> {
    const a = action as Action;
    const w = this.needs(id);
    const need = w.actions[a.kind] ?? '';
    const fit = this.fitFor(id, a.kind);
    if (!fit) throw new NoTool(this.matches(id)?.[need]?.why ?? `nothing in this world does ${a.kind}`);
    const schema = this.schema(id, fit.tool);
    const args = fill(fit, schema, this.facts(id, idemKey, a));
    const bad = this.invalid(schema, args);
    if (bad) throw new (w.needs[need]!.optional ? NoTool : Refused)(`${fit.tool} would not accept this: ${bad}`);
    const result = await this.call(id, fit.tool, args, signal, still);
    const error = errorOf(result);
    if (error) {
      if (w.retryable.some((x) => error.toLowerCase().includes(x))) throw new NotSent(error);
      // A time-out inside the tool leaves it open whether the work was done.
      if (/time[ds]?[ -]?out|internal/i.test(error)) throw new Error(error);
      throw new (w.needs[need]!.optional ? NoTool : Refused)(error);
    }
    const answer = dataOf(result);
    const ref = a.kind === 'request_approval' ? String(a.payload.ref) : idemKey;
    for (const x of new Set(idsIn(answer))) this.db.prepare('INSERT OR IGNORE INTO world_ref (session_id, external_id, ref, subject) VALUES (?,?,?,?)').run(id, x, ref, a.subject);
    return { tool: fit.tool, args, answer };
  }

  private needs(id: string): WorldNeeds { return this.engine.registry.one(id, 'world', 'world', Number.MAX_SAFE_INTEGER); }
  private fitFor(id: string, kind: string): Fit | undefined { return this.matches(id)?.[this.needs(id).actions[kind] ?? '']?.fits[0]; }
  private schema(id: string, name: string): Json {
    return JSON.parse((this.db.prepare('SELECT input_schema FROM world_tool WHERE session_id=? AND name=?').get(id, name) as { input_schema: string }).input_schema) as Json;
  }
  private invalid(schema: Json, args: Json): string | null {
    const { $id: _id, $schema: _schema, ...plain } = schema; // the checker would treat these as references to other files
    const r = new AjvJsonSchemaValidator().getValidator(plain as never)(args);
    return r.valid ? null : r.errorMessage ?? 'invalid input';
  }

  /** The world's own id for a person. They may have written to us before we read the list, so ours can differ; an address is never passed off as an id. */
  private personId(id: string, p: { id: string; email: string | null } | undefined): string | undefined {
    const row = this.db.prepare('SELECT id FROM world_person WHERE session_id=? AND email=?').get(id, p?.email ?? '') as { id: string } | undefined;
    return row?.id ?? (p && !p.id.includes('@') ? p.id : undefined);
  }
  emailOf(id: string, person: string): string | undefined {
    return (this.db.prepare('SELECT email FROM world_person WHERE session_id=? AND id=?').get(id, person) as { email: string } | undefined)?.email;
  }

  /** What we know about one action, by the names used in registry/world. */
  private facts(id: string, idemKey: string, a: ActionInput): (fact: string, property: string) => unknown {
    const p = this.engine.crm.prospect(id, a.subject);
    const b = a.payload ?? {};
    const asked = b.action as Action | undefined;
    const known: Record<string, unknown> = {
      key: idemKey,
      person_id: this.personId(id, p), name: p?.name, company: p?.company ?? undefined, email: a.to ?? p?.email ?? undefined,
      title: b.subject ?? (asked ? `Approve ${asked.kind.replaceAll('_', ' ')} for ${p?.name ?? asked.subject}?` : b.question ? 'A question for you' : a.kind === 'book_call' ? `Call with ${p?.name ?? a.subject}` : undefined),
      body: asked ? approvalText(b) : b.body ?? b.request ?? b.about ?? b.question ?? b.note ?? (b.done ? `Done: ${(b.done as Action).kind} for ${p?.name ?? a.subject}. ${JSON.stringify((b.done as Action).payload)}` : undefined),
      reason: asked ? (b.reasons as string[]).join('; ') : undefined,
      action_kind: asked?.kind,
      when: b.when, stage: b.stage, product_id: a.product_id ?? b.product_id,
      price: (asked ?? a).quotes?.length === 1 ? (asked ?? a).quotes![0]!.amount : undefined,
    };
    return (fact, property) => (fact === 'thread' ? this.threadId(id, a.subject, property) : known[fact]);
  }

  /** The conversation this answers: an id from the last mail this person sent, exactly as it came. */
  private threadId(id: string, subject: string, property: string): unknown {
    const row = this.db.prepare('SELECT d.body FROM inbound i JOIN event e ON e.seq=i.event_seq JOIN delivery d ON d.session_id=e.session_id AND d.event_id=e.event_key WHERE i.session_id=? AND i.subject=? ORDER BY i.event_seq DESC LIMIT 1').get(id, subject) as { body: string } | undefined;
    const m = ((JSON.parse(row?.body ?? '{}') as Json).payload ?? {}) as Json;
    return m[property] ?? (/reply|message/i.test(property) ? m.message_id : m.thread_id ?? m.conversation_id);
  }

  /** Which of our requests or people an event is about, by any id in it. Only when that is certain. */
  about(id: string, payload: unknown): { ref?: string; subject?: string } {
    const rows = idsIn(payload).flatMap((x) => {
      const ours = this.db.prepare('SELECT ref, subject FROM world_ref WHERE session_id=? AND external_id=?').all(id, x) as { ref: string; subject: string }[];
      return ours.length === 1 ? ours : [];
    });
    const only = (v: string[]): string | undefined => (new Set(v).size === 1 ? v[0] : undefined);
    return { ref: only(rows.map((r) => r.ref)), subject: only(rows.map((r) => r.subject)) };
  }

  private client(id: string): Promise<Client> {
    const known = this.clients.get(id);
    if (known) return known;
    const { url, token } = this.access(id);
    const fresh = (async () => {
      if (!url || !token) throw new Error('start_session gave no world.mcp_url or operator_token');
      const c = new Client({ name: 'operator-agent', version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }), { timeout: CALL_MS });
      return c;
    })();
    this.clients.set(id, fresh);
    fresh.catch(() => this.clients.delete(id));
    return fresh;
  }
  /** After any failed request the next one starts with a new connection. */
  private async ask<T>(id: string, request: Promise<T>): Promise<T> {
    try { return await request; } catch (e) { this.clients.delete(id); throw e; }
  }

  private async call(id: string, name: string, args: Json, signal?: AbortSignal, still: () => boolean = () => true): Promise<unknown> {
    let client: Client;
    try { client = await this.client(id); } catch (e) { throw new NotSent(`no connection to the world: ${text(e)}`); }
    // Connecting takes time; a stop may have come meanwhile.
    if (!this.open_(id)) throw new NotSent('the run has ended or its token has expired');
    if (!still()) throw new NotSent('something arrived while connecting that has to be handled first');
    try {
      // Not client.callTool: that can fail on a tool's answer after the tool has done its work.
      return await this.ask(id, client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema, { timeout: CALL_MS, ...(signal ? { signal } : {}) }));
    } catch (e) {
      // Only these say for certain that the tool never ran.
      if (e instanceof McpError && [ErrorCode.InvalidParams, ErrorCode.MethodNotFound].includes(e.code)) throw new Refused(e.message);
      if (e instanceof StreamableHTTPError && e.code !== undefined && ([401, 403, 404, 429, 503].includes(e.code))) throw new NotSent(e.message);
      if (/ECONNREFUSED|ENOTFOUND/.test(String((e as { cause?: { code?: string } }).cause?.code))) throw new NotSent(text(e));
      throw e;
    }
  }
}

/** Everything the owner needs to decide, in one text: the world may offer only one field for it. */
function approvalText(b: Json): string {
  const a = b.action as Action;
  const words = a.payload.body ?? a.payload.request ?? a.payload.question;
  return [
    `I want to: ${a.kind.replaceAll('_', ' ')}${a.to ? ` to ${a.to}` : ''}${a.product_id ? ` (${a.product_id})` : ''}`,
    typeof words === 'string' ? words : JSON.stringify(a.payload),
    `Why I ask: ${(b.reasons as string[]).join('; ')}`,
    ...((b.evidence as Json[] | undefined)?.length ? [`Evidence: ${JSON.stringify(b.evidence)}`] : []),
    `If yes: ${String(b.if_yes)}`,
    `If no: ${String(b.if_no)}`,
  ].join('\n');
}
