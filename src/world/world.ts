import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { NotSent, NoTool, Refused, type Engine, type Service } from '../engine.ts';
import { virtualMs } from '../frontdoor/events.ts';
import type { Action, ActionInput } from '../policy/gate.ts';
import type { WorldNeeds } from '../registry/schemas.ts';
import { tx, type Db } from '../store/db.ts';
import type { Product } from '../registry/schemas.ts';
import { NO, YES } from '../frontdoor/events.ts';
import { sha256 } from '../hash.ts';
import { dataOf, errorOf, idsIn, nextPage, objectsIn, peopleIn, saidIn, str } from './answers.ts';
import { readEvidence, readProducts, readRules } from './brief.ts';
import { fill, matchTools, type Fit, type Match } from './match.ts';
import { Lane } from './lane.ts';
import { channelsIn, contactsIn, leadsIn, moneyIn, ourMailChannel, ourPostChannel, ownerIn, teamChannel, type Channel, type Contact, type Lead, type Money } from './people.ts';

type Json = Record<string, unknown>;
type Log = (msg: string, extra?: Json) => void;
type SendInput = Parameters<Service['send']>[0];
const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const PEOPLE = 'prospects';
const CALL_MS = 25_000;
const MAX_RETRY_MS = 30_000;
const MAX_PAGES = 50;
/** How often we look whether the owner has decided. The event that says so can be late or lost. */
const LOOK_MS = 10_000;
/** An event waits this long for a fresh look at the world. */
const FRESH_MS = 15_000;
/** Before the first mail is handled, people are asked for this long; the other questions wait for quiet moments, and later answers still become rules. */
const QUESTIONS_MS = 20_000;
/** People can take long, and the world does nothing else meanwhile, so giving up early would gain nothing. */
const ASK_MS = 60_000;
const QUIET_CHECK_MS = 1_000;
/** Who goes first when several requests wait for the world. */
const WORK = 0;
const QUESTION = 1;
/** The CRM hears of an order from the delivery side, a moment after we do. */
const CRM_WAIT_MS = 2_000;
const CRM_TRIES = 4;
/** So often a write whose record does not show it is repeated under its key, before the owner is told. */
const WRITE_TRIES = 3;
const DAY_MS = 86_400_000;
/** The first event waits this long for us to know the business; after that it is stored and handled later. */
const FIRST_WAIT_MS = QUESTIONS_MS + 5_000;
/** What is good to know but not needed is given up after this. */
const EXTRA_MS = 90_000;
const ESSENTIAL_MS = 300_000;
const MAX_TOLD = 400;
type Run = { learned: number; channel: string | null; owner_id: string | null; slots: string | null; leads: string; channels: string };
type Told = { person: Contact; text: string };
type CallOptions = { signal?: AbortSignal; still?: () => boolean; rank?: number; timeoutMs?: number };

/**
 * The outside world of one run: its tools are unknown until the run starts, so they are read, matched to what our
 * actions need, and stored with the run. Nothing is written before that has worked, after a stop, or once the token has expired.
 */
export class World {
  private engine!: Engine;
  private readonly clients = new Map<string, Promise<Client>>();
  private readonly loops = new Map<string, Promise<void>>();
  private readonly lanes = new Map<string, Lane>();
  private readonly money = new Map<string, Money>();
  private readonly closing = new AbortController();
  private readonly watching: Promise<void>[] = [];
  private readonly log: Log;

  constructor(private readonly db: Db, private readonly o: { log?: Log; retryMs?: number; lookMs?: number; questionsMs?: number; firstWaitMs?: number; askMs?: number } = {}) {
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
    const learning = this.learn(id).catch((e) => this.log('world failed', { run: id, error: text(e) }));
    this.loops.set(id, learning);
    this.watching.push(learning.then(() => this.watch(id)));
  }
  /** Do we know what this run sells, and who is in it? Until then nothing is handled. */
  known(id: string): boolean {
    return !this.access(id).url || this.run(id)?.learned === 1;
  }
  private run(id: string): Run | undefined {
    return this.db.prepare('SELECT learned, channel, owner_id, slots, leads, channels FROM world_run WHERE session_id=?').get(id) as Run | undefined;
  }
  private contact(id: string, person: string): (Omit<Contact, 'questions'>) | undefined {
    return this.db.prepare('SELECT person_id, name, role, company, lead_id, channel_id, handle, ours FROM world_contact WHERE session_id=? AND person_id=?').get(id, person) as Omit<Contact, 'questions'> | undefined;
  }
  /** Resolves when there is nothing more to learn about this run's world. */
  async settled(id: string): Promise<void> { await this.loops.get(id); }
  async close(): Promise<void> {
    this.closing.abort();
    await Promise.all(this.loops.values()); // these may still add something to watch
    await Promise.all(this.watching);
    for (const c of this.clients.values()) await c.then((x) => x.close(), () => {});
  }

  private pause(ms: number): Promise<void> {
    return new Promise((r) => {
      if (this.closing.signal.aborted) return r();
      const done = () => { clearTimeout(t); this.closing.signal.removeEventListener('abort', done); r(); };
      const t = setTimeout(done, ms);
      this.closing.signal.addEventListener('abort', done);
    });
  }
  /** Repeats a read until it works, the run is over, or it has taken too long. */
  private async insist(id: string, what: string, read: () => Promise<void>, limitMs = Infinity): Promise<boolean> {
    const end = Date.now() + limitMs;
    for (let wait = this.o.retryMs ?? 500; this.open_(id) && !this.closing.signal.aborted && Date.now() < end; wait = Math.min(wait * 2, MAX_RETRY_MS)) {
      try {
        await read();
        return true;
      } catch (e) {
        this.log(`${what} failed`, { run: id, error: text(e), again_in_ms: wait });
        await this.pause(wait);
      }
    }
    return false;
  }

  private async learn(id: string): Promise<void> {
    if (!this.matches(id) && !(await this.insist(id, 'tools/list', () => this.readTools(id)))) return;
    if (this.run(id)!.learned) return;
    if (await this.readBusiness(id)) return;
    this.db.prepare('UPDATE world_run SET learned=1 WHERE session_id=?').run(id);
    const m = this.matches(id)![PEOPLE];
    if (m?.fits.length) await this.insist(id, 'reading prospects', () => this.readPeople(id, m.fits));
  }

  private async readTools(id: string): Promise<void> {
    const client = await this.client(id);
    const tools: { name: string; description?: string; inputSchema: Json; annotations?: { readOnlyHint?: boolean } }[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.ask(id, () => client.request({ method: 'tools/list', params: cursor ? { cursor } : {} }, ListToolsResultSchema, { timeout: CALL_MS }));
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

  /** One read through the best tool for a need. Undefined if this world has none. */
  private async look(id: string, need: string, known: Json = {}, o: CallOptions = {}): Promise<unknown> {
    const fit = this.matches(id)?.[need]?.fits[0];
    if (!fit) return undefined;
    const schema = this.schema(id, fit.tool);
    const args = fill(fit, schema, (fact) => known[fact], true);
    const bad = this.invalid(schema, args);
    if (bad) throw new Error(`${fit.tool} would not accept this: ${bad}`);
    const r = await this.call(id, fit.tool, args, o);
    const error = errorOf(r);
    if (error) throw new Error(error);
    return dataOf(r);
  }

  /**
   * Reads what this run sells, its rules and its people, asks the owner's side what is not written down, and stores it all
   * at once: after a crash half-way it is read again, and after that never, so a later price is not undone. False if this
   * world has no such pages and people.
   */
  private async readBusiness(id: string): Promise<boolean> {
    const has = (need: string): boolean => (this.matches(id)?.[need]?.fits.length ?? 0) > 0;
    if (!has('directory') || !has('leads')) return false;
    const w = this.needs(id);
    const pages: { id: string; updated: string; text: string }[] = [];
    let leads: Lead[] = [];
    let channels: Channel[] = [];
    let directory: unknown;
    const essential = (what: string, read: () => Promise<void>) => this.insist(id, what, read, ESSENTIAL_MS);
    await Promise.all([
      essential('reading the people', async () => { directory = await this.look(id, 'directory'); }),
      essential('reading the channels', async () => { channels = channelsIn(await this.look(id, 'channels')); }),
      essential('reading the leads', async () => { leads = leadsIn(await this.look(id, 'leads')); }).then(() => Promise.all(leads.map((l) => this.insist(id, 'reading a lead', async () => {
        const more = leadsIn({ x: objectsIn(await this.look(id, 'lead', { lead: l.id }), (o) => str(o.stage) !== undefined).map((o) => ({ lead_id: l.id, company: l.company, ...o })) })[0];
        if (more) Object.assign(l, { notes: more.notes ?? l.notes, stage: more.stage ?? l.stage, size: more.size ?? l.size });
      }, EXTRA_MS)))),
      (async () => {
        let ids: string[] = [];
        await essential('reading the list of pages', async () => { ids = objectsIn(await this.look(id, 'pages'), (o) => str(o.id) !== undefined).map((o) => str(o.id)!); });
        await Promise.all(ids.map((page) => essential(`reading page ${page}`, async () => {
          const p = objectsIn(await this.look(id, 'page', { page_id: page }), (o) => str(o.text) !== undefined)[0];
          if (p) pages.push({ id: page, updated: str(p.updated) ?? '', text: str(p.text)!.split('\n').filter((l) => !this.distrusted(id, l)).join('\n') });
        })));
      })(),
    ]);
    if (!this.open_(id) || this.closing.signal.aborted) return true; // read again after a restart
    const everything = pages.map((p) => p.text).join('\n');
    const contacts = contactsIn(directory, channels, leads, everything);
    if (!contacts.length) return false;
    const times = await this.openTimes(id, ownerIn(directory));
    const asking = this.askAround(id, contacts.filter((c) => c.ours));
    await Promise.race([asking.done, this.pause(this.o.questionsMs ?? QUESTIONS_MS)]);
    const told = asking.heard();
    if (!this.open_(id) || this.closing.signal.aborted) return true;

    const envelope = JSON.parse((this.db.prepare('SELECT envelope FROM session WHERE id=?').get(id) as { envelope: string }).envelope) as Json;
    const brief = [...pages].sort((a, b) => Number(b.id === envelope.owner_brief_id) - Number(a.id === envelope.owner_brief_id) || (a.updated < b.updated ? 1 : -1)).find((p) => readProducts(p.text).length);
    const proof = pages.filter((p) => /evidence/i.test(`${p.id} ${p.text.slice(0, 200)}`) && p !== brief).map((p) => readEvidence(p.text));
    const listed = brief ? readProducts(brief.text) : [];
    const wanted = (Array.isArray(envelope.products) ? envelope.products : []).map((x) => (typeof x === 'string' ? x : str((x as Json | null)?.id) ?? str((x as Json | null)?.product_id)));
    const sold = listed.some((p) => wanted.includes(p.id)) ? listed.filter((p) => wanted.includes(p.id)) : listed;
    const ownerId = ownerIn(directory);
    const reg = this.engine.registry;
    const now = this.engine.sessions.get(id)!.virtual_ms;

    tx(this.db, () => {
      const put = (kind: 'products' | 'rules' | 'owner' | 'actions', entry: { id: string }) => reg.put(id, kind, entry.id, entry, now, 'world');
      // What we had of our own is not what this owner sells.
      for (const p of reg.current(id, 'products', now)) put('products', { ...p.body, status: 'paused' } as Product);
      for (const p of listed) put('products', { ...p, status: sold.includes(p) ? 'active' : 'paused', delivery_channel: w.run?.delivery_channel ?? 'factory_contract_v1', evidence: proof.flatMap((x) => x.evidence), limits: proof.flatMap((x) => x.limits) } as Product);
      for (const r of reg.current(id, 'rules', now)) if (w.run?.tiers[r.id]) put('rules', { ...r.body, tier: w.run.tiers[r.id], text: w.run.texts[r.id] ?? r.body.text } as { id: string });
      for (const { body: a } of reg.current(id, 'actions', now)) put('actions', { ...a, actions: Object.fromEntries(Object.entries(a.actions).map(([kind, def]) => [kind, { ...def, tier: w.run?.actions[kind] ?? def.tier }])) } as { id: string });
      const read = pages.map((p) => ({ p, rules: readRules(p.text) }));
      for (const r of read.flatMap((x) => x.rules)) put('rules', r);
      // A page we could not take apart is still the owner's word.
      for (const { p } of read.filter((x) => x.p !== brief && !x.rules.length && !readEvidence(x.p.text).evidence.length)) put('rules', { id: `PAGE-${sha256(p.id).slice(0, 8)}`, text: `Page "${p.id}" (may be out of date): ${p.text.slice(0, 1500)}` } as { id: string });
      for (const [i, line] of (brief?.text.split('\n') ?? []).filter((l) => /^\s*NOTE:/.test(l)).entries()) put('rules', { id: `BRIEF-NOTE-${i + 1}`, text: line.trim() } as { id: string });
      this.keepTold(id, told);
      const owner = contacts.find((c) => c.person_id === ownerId);
      put('owner', { ...reg.one(id, 'owner', 'owner', now), ...w.run?.owner, ...(owner ? { name: owner.name } : {}) });
      for (const c of contacts) this.keep(id, c);
      this.db.prepare('UPDATE world_run SET learned=1, owner_id=?, slots=?, channel=?, leads=?, channels=? WHERE session_id=?').run(ownerId ?? null, times ? JSON.stringify(times) : null, teamChannel(channels, contacts.filter((c) => c.ours).map((c) => c.person_id)), JSON.stringify(leads), JSON.stringify(channels), id);
      // The first person of each company gets our first mail. The others are known, and are answered when they write.
      const first = new Map(contacts.filter((x) => x.lead_id).reverse().map((c) => [c.lead_id, c]));
      for (const c of contacts.filter((x) => x.lead_id)) this.announce(id, c, leads.find((l) => l.id === c.lead_id)!, first.get(c.lead_id) === c);
      if (has('post') && ourPostChannel(channels)) for (let n = 1; n <= (w.run?.posts ?? 0); n++) this.engine.events.put(id, `post/${n}`, { type: 'post_due' }, null, { origin: 'internal' });
    });
    this.log('business', { run: id, sells: sold.map((p) => p.id), pages: pages.map((p) => p.id), prospects: contacts.filter((c) => c.lead_id).length, ours: contacts.filter((c) => c.ours).map((c) => c.person_id), told: told.length });
    asking.later((t) => {
      if (!this.open_(id) || this.closing.signal.aborted) return;
      tx(this.db, () => this.keepTold(id, [t]));
      this.log('late answer', { run: id, from: t.person.person_id });
    });
    this.watching.push(asking.done);
    return true;
  }

  private distrusted(id: string, words: string): boolean {
    return this.needs(id).distrust.some((x) => words.toLowerCase().includes(x));
  }
  /** What the owner's people said is a rule of this run. Call inside a transaction. */
  private keepTold(id: string, told: Told[]): void {
    const now = this.engine.sessions.get(id)!.virtual_ms;
    for (const { person: p, text } of told) {
      const rule = { id: `TOLD-${sha256([p.person_id, text]).slice(0, 8)}`, text: `${p.name}${p.role ? ` (${p.role})` : ''} told us: "${text}"` };
      this.engine.registry.put(id, 'rules', rule.id, rule, now, 'world');
    }
  }
  /** Call inside a transaction. */
  private keep(id: string, c: Contact): void {
    this.db.prepare('INSERT OR REPLACE INTO world_contact (session_id, person_id, name, role, company, lead_id, channel_id, handle, ours) VALUES (?,?,?,?,?,?,?,?,?)').run(id, c.person_id, c.name, c.role, c.company, c.lead_id, c.channel_id, c.handle, Number(c.ours));
    if (!c.ours) this.db.prepare('INSERT OR REPLACE INTO world_person (session_id, email, id) VALUES (?,?,?)').run(id, (c.handle ?? c.person_id).trim().toLowerCase(), c.person_id);
  }
  private announce(id: string, c: Contact, lead: Lead | undefined, write: boolean): void {
    const notes = [lead?.size ? `Company size: ${lead.size}.` : '', lead?.notes ?? ''].filter(Boolean).join(' ');
    const left = this.needs(id).stages[this.engine.crm.owner(id, this.engine.sessions.get(id)!.virtual_ms).pipeline.opted_out]?.as.includes(lead?.stage ?? '');
    const prospect = { id: c.person_id, name: c.name, email: c.handle ?? c.person_id, company: c.company ?? undefined, role: c.role ?? undefined, notes: notes || undefined };
    // Stored right here too: their mail may already be waiting ahead of this event, and must find them.
    this.engine.crm.apply({ session_id: id, seq: 0 } as Parameters<Engine['crm']['apply']>[0], [{ t: 'prospect', ...prospect }], this.engine.sessions.get(id)!.virtual_ms);
    if (write || left) this.engine.events.put(id, `prospect/${c.person_id}`, { type: 'prospect_added', prospect: { ...prospect, ...(left ? { opted_out: true } : { stage: this.needs(id).run?.leads_start_at }) } }, null);
  }

  /**
   * Asks everyone on the owner's side, one question at a time and each only once, their own suggested questions first. Once
   * we know enough to start, only while there is no other work. What someone says to several questions is their "I do not know".
   */
  private askAround(id: string, people: Contact[]): { done: Promise<void>; heard: () => Told[]; later: (f: (t: Told) => void) => void } {
    const lists = people.map((p) => [...new Set([...p.questions, ...this.needs(id).questions])]);
    const all = people.map((person) => ({ person, said: [] as string[] }));
    let tell: ((t: Told) => void) | undefined;
    const over = (): boolean => !this.open_(id) || this.closing.signal.aborted;
    const one = async (i: number, body: string): Promise<void> => {
      const { person, said } = all[i]!;
      while (tell && !over() && !this.engine.quiet(id)) await this.pause(Math.min(QUIET_CHECK_MS, this.o.lookMs ?? QUIET_CHECK_MS));
      if (over()) return;
      try {
        const a = saidIn(await this.look(id, 'ask', { person_id: person.person_id, body }, this.asking()))?.replace(/\s+/g, ' ').slice(0, MAX_TOLD);
        if (!a || this.distrusted(id, a)) return;
        said.push(a);
        if (said.indexOf(a) === said.length - 1) tell?.({ person, text: a });
      } catch (e) { this.log(`asking ${person.person_id} failed`, { run: id, error: text(e) }); }
    };
    const done = (async () => {
      for (let n = 0; lists.some((l) => n < l.length); n++) for (const [i, l] of lists.entries()) { const q = l[n]; if (q !== undefined) await one(i, q); }
    })();
    return { done, later: (f) => { tell = f; }, heard: () => all.flatMap(({ person, said }) => said.filter((a) => said.filter((x) => x === a).length === 1).map((text) => ({ person, text }))) };
  }
  private asking(): CallOptions { return { rank: QUESTION, timeoutMs: this.o.askMs ?? ASK_MS, signal: this.closing.signal }; }

  private async openTimes(id: string, owner: string | null | undefined): Promise<string[] | undefined> {
    try {
      const v = await this.look(id, 'slots', { person_id: owner ?? undefined });
      const list = objectsIn(v, (o) => Array.isArray(o.slots))[0]?.slots as unknown[] | undefined;
      return list?.flatMap((x) => (typeof x === 'string' ? [x] : str((x as Json | null)?.slot) ?? str((x as Json | null)?.id) ?? []));
    } catch (e) { this.log('reading the calendar failed', { run: id, error: text(e) }); return undefined; }
  }
  private async readSlots(id: string): Promise<void> {
    const times = await this.openTimes(id, this.run(id)?.owner_id);
    if (times) this.db.prepare('UPDATE world_run SET slots=? WHERE session_id=?').run(JSON.stringify(times), id);
  }

  /** Looks up every open request, in case the event with the answer never comes. */
  private async readDecisions(id: string): Promise<void> {
    const open = this.db.prepare("SELECT r.external_id x, r.ref FROM world_ref r JOIN approval a ON a.session_id=r.session_id AND a.id=r.ref WHERE r.session_id=? AND a.state='open'").all(id) as { x: string; ref: string }[];
    for (const { x, ref } of open) {
      const v = await this.look(id, 'approval_status', { approval_id: x });
      const found = objectsIn(v, (o) => str(o.status) !== undefined)[0];
      const status = str(found?.status)?.toLowerCase() ?? '';
      // Not `reason`: that is what we wrote when we asked.
      const note = str(found?.note) ?? str(found?.comment);
      const comment = note && !this.distrusted(id, note) ? note.slice(0, MAX_TOLD) : undefined;
      if (YES.includes(status) || NO.includes(status)) this.engine.events.ingest(id, `looked-up/${x}`, { type: 'owner_decision', ref, approve: YES.includes(status), comment }, null);
    }
  }
  private async watch(id: string): Promise<void> {
    if (!this.matches(id)?.approval_status?.fits.length) return;
    while (this.open_(id) && !this.closing.signal.aborted) {
      await this.pause(this.o.lookMs ?? LOOK_MS);
      if (this.open_(id) && !this.closing.signal.aborted) await this.readDecisions(id).catch((e) => this.log('looking up approvals failed', { run: id, error: text(e) }));
    }
  }

  /** Before an event is handled: finish learning, let what an outage stopped try again, and look at what may have changed. Never fails. */
  async before(id: string, kind: string, payload: unknown): Promise<void> {
    if (this.loops.has(id) && !this.known(id)) await Promise.race([this.settled(id), this.pause(this.o.firstWaitMs ?? FIRST_WAIT_MS)]);
    if (!this.ready(id) || !this.known(id)) return;
    this.engine.outbox.wake(id);
    if (kind === 'tick') void this.look(id, 'metrics').then((m) => m === undefined || this.spending(id, m), (e) => this.log('reading the metrics failed', { run: id, error: text(e) }));
    const who = str((payload as Json | null)?.from_person);
    await Promise.race([
      Promise.allSettled([this.readDecisions(id), this.readSlots(id), who && kind === 'mail.received' && !this.contact(id, who) ? this.meet(id, who, payload as Json) : undefined]),
      this.pause(FRESH_MS),
    ]);
  }

  /** What was spent and earned decides about more posts. Answers to people who wrote to us are never weighed against money. */
  private spending(id: string, metrics: unknown): void {
    this.log('metrics', { run: id, metrics });
    const money = moneyIn(metrics);
    this.money.set(id, money);
    const sum = (k: 'spent' | 'earned'): number => Object.values(money).reduce((n, c) => n + c[k], 0);
    const run = this.needs(id).run;
    if (!run || !this.open_(id) || !this.fitFor(id, 'publish_post') || sum('spent') <= sum('earned')) return;
    if (!ourPostChannel(JSON.parse(this.run(id)?.channels ?? '[]') as Channel[], money)) return;
    const posts = this.db.prepare("SELECT state, virtual_ms at FROM event WHERE session_id=? AND event_key LIKE 'internal/post/%' ORDER BY seq").all(id) as { state: string; at: number }[];
    const now = this.engine.sessions.get(id)!.virtual_ms;
    if (posts.length >= run.posts_max || posts.some((p) => ['pending', 'processing'].includes(p.state) || now - p.at < run.posts_apart_days * DAY_MS)) return;
    this.engine.events.put(id, `post/${posts.length + 1}`, { type: 'post_due' }, null, { origin: 'internal' });
  }

  /** Is this request about someone at a lead of this world's CRM? A post is about nobody. */
  private aboutLead(id: string, a: ActionInput): boolean {
    return (this.matches(id)?.leads?.fits.length ?? 0) > 0 && this.engine.crm.prospect(id, a.subject) !== undefined;
  }
  /** We do not know which lead this person belongs to, so the CRM is read again. Without an answer nothing is asked, and it is tried again later. */
  private async findLead(id: string, person: string): Promise<void> {
    this.log('no lead_id for a request for approval, looking it up again', { run: id, person });
    let lead: string | null | undefined;
    try {
      const leads = leadsIn(await this.look(id, 'leads'));
      lead = contactsIn(await this.look(id, 'directory'), [], leads, '').find((x) => x.person_id === person)?.lead_id;
    } catch (e) { throw new NotSent(`the lead_id of ${person} could not be read: ${text(e)}`); }
    if (!lead) throw new NotSent(`the CRM shows no lead_id for ${person}`);
    this.db.prepare('UPDATE world_contact SET lead_id=? WHERE session_id=? AND person_id=?').run(lead, id, person);
  }

  /** Someone we were not told about writes: look them up again, and otherwise keep what their mail says about who they are. */
  private async meet(id: string, who: string, mail: Json): Promise<void> {
    const run = this.run(id)!;
    const leads = JSON.parse(run.leads) as Lead[];
    let channels = JSON.parse(run.channels) as Channel[];
    let c: Contact | undefined;
    try {
      channels = channelsIn(await this.look(id, 'channels'));
      c = contactsIn(await this.look(id, 'directory'), channels, leads, '').find((x) => x.person_id === who);
    } catch (e) { this.log('looking someone up failed', { run: id, error: text(e) }); }
    const lead = leads.find((l) => l.id === (str(mail.lead_id) ?? c?.lead_id));
    c ??= { person_id: who, name: who, role: null, company: lead?.company ?? null, lead_id: null, channel_id: ourMailChannel(channels)?.id ?? null, handle: null, ours: false, questions: [] };
    tx(this.db, () => this.keep(id, { ...c, company: c.company ?? lead?.company ?? null, lead_id: c.lead_id ?? lead?.id ?? null }));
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
    const service: Service = { idempotent: false, send: (i) => this.send(i), repeats: (id, kind) => (kind === 'ask_owner' && this.asksPeople(id)) || Object.values(this.fitFor(id, kind)?.args ?? {}).includes('key') };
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
    return { ...Object.fromEntries(['mail', 'media', 'calendar', 'pipeline', 'delivery', 'approvals'].map((n) => [n, service])), handoff };
  }

  private async send({ sessionId: id, idemKey, action, signal, still }: SendInput): Promise<unknown> {
    const a = action as Action;
    const w = this.needs(id);
    if (a.kind === 'ask_owner' && this.asksPeople(id)) {
      // About our own trouble there is nothing a person could look up: that goes to the chat.
      if (a.payload.failed_event === undefined && a.payload.failed_send === undefined) return this.askOwner(id, idemKey, a);
      return this.send({ sessionId: id, idemKey, action: { ...a, kind: 'notify_owner', payload: { note: a.payload.question } }, signal, still });
    }
    if (a.kind === 'update_pipeline' && !a.payload.known && this.behind(id, a.subject, String(a.payload.stage))) return { skipped: 'this person or a colleague is further on' };
    const need = w.actions[a.kind] ?? '';
    const fit = this.fitFor(id, a.kind);
    if (!fit) throw new NoTool(this.matches(id)?.[need]?.why ?? `nothing in this world does ${a.kind}`);
    if (a.kind === 'request_approval') {
      // It waited for a lead_id or a connection, and a newer request took its place meanwhile.
      if (this.engine.outbox.approval(id, String(a.payload.ref))?.state === 'void') return { skipped: 'this request is out of date' };
      if (this.aboutLead(id, a) && !this.contact(id, a.subject)?.lead_id) await this.findLead(id, a.subject);
    }
    const schema = this.schema(id, fit.tool);
    if (a.kind === 'update_pipeline' && this.stageFor(id, fit, schema, String(a.payload.stage)) === null) {
      const p = Object.entries(fit.args).find(([, f]) => f === 'stage')![0];
      this.log('stage not sent', { run: id, stage: a.payload.stage, allowed: (schema.properties as Record<string, Json>)[p]!.enum });
      return { skipped: 'this world has no word for that stage' };
    }
    if (a.kind === 'update_pipeline' && this.lastTold(id, a.subject, fit) === this.stageFor(id, fit, schema, String(a.payload.stage))) return { skipped: 'the record has that stage already' };
    // Our own notes are cut to what fits; a customer's mail never is.
    const args = fill(fit, schema, this.facts(id, idemKey, a, fit, schema), !['send_mail', 'publish_post'].includes(a.kind));
    const bad = this.invalid(schema, args);
    if (bad) throw new (w.needs[need]!.optional ? NoTool : Refused)(`${fit.tool} would not accept this: ${bad}`);
    let result = await this.call(id, fit.tool, args, { signal, still });
    for (let n = 1; a.kind === 'update_pipeline' && this.tooEarly(w, errorOf(result)); n++) {
      // Some worlds set this stage themselves when the order comes in, and take it from nobody else.
      const stage = await this.stageInCrm(id, a.subject);
      if (stage !== undefined && stage === args[Object.entries(fit.args).find(([, f]) => f === 'stage')?.[0] ?? '']) return { skipped: 'this world set that stage itself' };
      if (n === CRM_TRIES && this.ordered(id, a.subject)) {
        if (stage !== undefined) this.stageBefore(id, a.subject);
        this.log('stage not taken', { run: id, stage: a.payload.stage, error: errorOf(result) });
        return { skipped: 'the order is placed, and this world takes that stage from nobody' };
      }
      if (n === CRM_TRIES) break;
      await this.pause(this.o.retryMs ?? CRM_WAIT_MS);
      result = await this.call(id, fit.tool, args, { signal, still });
    }
    const error = errorOf(result);
    if (error) {
      if (a.kind === 'book_call' && /taken|not (?:open|available)|already booked|unknown.slot|slot.unknown/i.test(error)) await this.slotGone(id, a, idemKey);
      if (w.retryable.some((x) => error.toLowerCase().includes(x))) throw new NotSent(error);
      // A time-out inside the tool leaves it open whether the work was done.
      if (/time[ds]?[ -]?out|internal/i.test(error)) throw new Error(error);
      throw new (w.needs[need]!.optional ? NoTool : Refused)(error);
    }
    await this.readBack(id, idemKey, a, fit, schema, args);
    const answer = dataOf(result);
    const ref = a.kind === 'request_approval' ? String(a.payload.ref) : idemKey;
    if (a.kind === 'book_call') {
      const stage = this.engine.crm.owner(id, this.engine.sessions.get(id)!.virtual_ms).pipeline.moves.book_call;
      // They may have agreed to the pilot in the same mail; the call is news all the same.
      if (stage) this.engine.outbox.enqueue(id, { kind: 'update_pipeline', subject: a.subject, step: `stage/${stage}`, payload: { stage } }, null);
    }
    // Ids we sent ourselves name a person or a product, not this action.
    const ours = new Set(Object.entries(fit.args).flatMap(([p, f]) => (['person_id', 'lead', 'title', 'email', 'product_id', 'channel'].includes(f) ? [String(args[p])] : [])));
    for (const x of new Set(idsIn(answer).filter((v) => !ours.has(v)))) this.db.prepare('INSERT OR IGNORE INTO world_ref (session_id, external_id, ref, subject) VALUES (?,?,?,?)').run(id, x, ref, a.subject);
    const now = this.engine.sessions.get(id)!.virtual_ms;
    return { tool: fit.tool, args, answer, at: new Date(now).toISOString(), prices: this.engine.prices.versions(id, now) };
  }

  /**
   * Does the world's own record show what we just wrote? If not, this counts as unknown, so the write is repeated under the
   * same key, and after a few times the owner is told. A record that cannot be read proves nothing: then the world's yes stands.
   */
  private async readBack(id: string, idemKey: string, a: Action, fit: Fit, schema: Json, args: Json): Promise<void> {
    const check = this.needs(id).checks[a.kind];
    if (!check || !this.matches(id)?.[check.need]?.fits.length) return;
    const at = (fact: string): string | undefined => Object.entries(fit.args).find(([, f]) => f === fact)?.[0];
    const sent = (fact: string): unknown => { const p = at(fact); return p === undefined ? undefined : args[p]; };
    const wrong = (v: unknown): string | null => {
      const by = check.by && sent(check.by);
      const about = objectsIn(v, (o) => Object.values(o).some((x) => x === by));
      // Found by nothing we know, although the list is there: either it is empty, or it is about other people only.
      if (by !== undefined && !about.length && !JSON.stringify(v ?? '').includes(String(by))) return `it has no ${String(by)}`;
      for (const fact of check.same) {
        const [p, want] = [at(fact), sent(fact)];
        const found = p === undefined || want === undefined ? [] : objectsIn(about.length ? about : v, (o) => p in o).map((o) => o[p]);
        if (!found.length || found.includes(want)) continue;
        // The world may have moved a stage on by itself.
        const order = fact === 'stage' ? ((schema.properties as Record<string, Json>)[p!]?.enum as unknown[] | undefined) ?? [] : [];
        if (found.some((x) => order.indexOf(x) > order.indexOf(want))) continue;
        return `it says ${p} ${String(found[0])}, not ${String(want)}`;
      }
      return null;
    };
    let why: string | null = null;
    for (let n = 1; n <= CRM_TRIES; n++) {
      if (n > 1) await this.pause(this.o.retryMs ?? CRM_WAIT_MS);
      try {
        why = wrong(await this.look(id, check.need, { order_id: sent('order_id'), lead: sent('lead') }));
      } catch (e) {
        if (!/not.?found|unknown.order|no such/i.test(text(e))) return this.log('record not read back', { run: id, kind: a.kind, error: text(e) });
        why = text(e);
      }
      if (!why) return;
    }
    this.log('record does not show it', { run: id, kind: a.kind, why });
    const error = `the world said yes, but its record does not show it: ${why}`;
    throw (this.engine.outbox.byKey(id, idemKey)?.attempts ?? 0) >= WRITE_TRIES ? new Refused(error) : new Error(error);
  }

  private ordered(id: string, subject: string): boolean {
    return this.db.prepare("SELECT 1 FROM outbox WHERE session_id=? AND kind='place_order' AND state='done' AND json_extract(action,'$.subject')=?").get(id, subject) !== undefined;
  }
  private async stageInCrm(id: string, subject: string): Promise<string | undefined> {
    const lead = this.contact(id, subject)?.lead_id;
    if (!lead) return undefined;
    try { return str(objectsIn(await this.look(id, 'lead', { lead }), (o) => str(o.stage) !== undefined)[0]?.stage); } catch { return undefined; }
  }
  /** The CRM does not take the stage, so it gets the last one it can know: a call that is booked. */
  private stageBefore(id: string, subject: string): void {
    const booked = this.db.prepare("SELECT 1 FROM outbox WHERE session_id=? AND kind='book_call' AND state='done' AND json_extract(action,'$.subject')=?").get(id, subject);
    const stage = this.engine.crm.owner(id, this.engine.sessions.get(id)!.virtual_ms).pipeline.moves.book_call;
    if (booked && stage) this.engine.outbox.enqueue(id, { kind: 'update_pipeline', subject, step: `stage/${stage}/known`, payload: { stage, known: true } }, null);
  }
  /** The last stage this world took from us for the record this person is on. Several people can share one. */
  private lastTold(id: string, subject: string, fit: Fit): string | undefined {
    const at = (fact: string): string | undefined => Object.entries(fit.args).find(([, f]) => f === fact)?.[0];
    const [stage, lead] = [at('stage'), this.contact(id, subject)?.lead_id];
    const rows = this.db.prepare("SELECT json_extract(action,'$.subject') who, result FROM outbox WHERE session_id=? AND kind='update_pipeline' AND state='done' AND json_extract(result,'$.args') IS NOT NULL ORDER BY seq DESC").all(id) as { who: string; result: string }[];
    const row = rows.find((r) => r.who === subject || (lead && this.contact(id, r.who)?.lead_id === lead));
    return row && stage ? str((JSON.parse(row.result) as { args: Json }).args[stage]) : undefined;
  }
  private tooEarly(w: WorldNeeds, error: string | undefined | null): boolean {
    return !!error && w.too_early.some((x) => error.toLowerCase().includes(x));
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

  /** Can this world's people be asked in words, instead of sending a form for approval? */
  private asksPeople(id: string): boolean {
    return this.matches(id)?.ask?.fits.length !== undefined && this.matches(id)!.ask!.fits.length > 0 && !!this.run(id)?.owner_id;
  }
  /** The question goes to everyone on the owner's side, because each knows other things. Their answers start the agent again. */
  private async askOwner(id: string, idemKey: string, a: Action): Promise<unknown> {
    const people = this.db.prepare('SELECT person_id, name, role FROM world_contact WHERE session_id=? AND ours=1 ORDER BY person_id=? DESC, person_id').all(id, this.run(id)!.owner_id) as { person_id: string; name: string; role: string | null }[];
    const question = String(a.payload.question).slice(0, 500);
    const answers = await Promise.allSettled(people.map(async (p) => {
      const said = saidIn(await this.look(id, 'ask', { person_id: p.person_id, body: question }, this.asking()));
      return said && !this.distrusted(id, said) ? [`${p.name}${p.role ? ` (${p.role})` : ''}: ${said.slice(0, 600)}`] : [];
    }));
    const heard = answers.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    const why = answers.flatMap((r) => (r.status === 'rejected' ? [text(r.reason)] : []));
    for (const [i, r] of answers.entries()) if (r.status === 'rejected') this.log(`asking ${people[i]!.person_id} failed`, { run: id, error: text(r.reason) });
    // They had their time, and asking again would keep the world busy just as long. The customer still needs an answer.
    // Someone this run does not know will not be known a moment later either.
    const late = why.some((x) => /timed out|persona_unknown/i.test(x));
    if (!heard.length && !late) throw new NotSent(`nobody answered${why.slice(0, 1).map((x) => `: ${x}`).join('')}`);
    const outcome = heard.length ? `The owner answered "${question}":\n${heard.join('\n')}` : `Nobody answered "${question}" in time. Do not ask it again: answer the customer with what you know, and say what is still open.`;
    if (this.engine.crm.prospect(id, a.subject)) this.engine.events.ingest(id, `asked/${idemKey}`, { type: 'owner_answer', prospect_id: a.subject, text: outcome }, null, { origin: 'internal' });
    return { question, answers: heard };
  }
  /** The time went to someone else, or the calendar changed: the agent hears what is open now and offers that. */
  private async slotGone(id: string, a: Action, idemKey: string): Promise<never> {
    await this.readSlots(id);
    const open = this.engine.crm.openSlots(id) ?? [];
    this.engine.events.ingest(id, `slot-gone/${idemKey}`, { type: 'owner_answer', prospect_id: a.subject, text: `The call at ${String(a.payload.when)} could not be booked: that time is gone. Nothing is booked. Open times: ${open.join(', ') || 'none'}. Tell them, and offer one that is open.` }, null, { origin: 'internal' });
    throw new NoTool('that time is no longer open');
  }
  /** One record can stand for several people, and sends can be late: news about a stage never undoes a later one. */
  private behind(id: string, subject: string, stage: string): boolean {
    const p = this.engine.crm.prospect(id, subject);
    const lead = this.contact(id, subject)?.lead_id;
    if (!p) return false;
    const { stages, opted_out, closed } = this.engine.crm.owner(id, this.engine.sessions.get(id)!.virtual_ms).pipeline;
    const said = (s: string): boolean => (this.needs(id).stages[s]?.as.length ?? 1) > 0;
    const rank = (s: string): number => stages.indexOf(s);
    if (p.stage === opted_out && stage !== opted_out) return true;
    if (said(p.stage) && !closed.includes(stage) && rank(p.stage) > rank(stage)) return lead !== undefined;
    const others = lead ? this.engine.crm.colleagues(id, p).filter((o) => this.contact(id, o.id)?.lead_id === lead && o.stage !== opted_out && rank(o.stage) > 0) : [];
    return others.some((o) => (closed.includes(stage) ? !closed.includes(o.stage) && this.engine.crm.repliedSince(id, o.id, 0) : rank(o.stage) > rank(stage)));
  }
  /** Our stage in this tool's words; null if it has none for it. */
  private stageFor(id: string, fit: Fit, schema: Json, stage: string): string | null {
    const p = Object.entries(fit.args).find(([, f]) => f === 'stage')?.[0] ?? '';
    const allowed = ((schema.properties as Record<string, Json>)[p] ?? {}).enum;
    if (!Array.isArray(allowed)) return stage;
    const words = this.needs(id).stages[stage]?.as ?? [stage];
    return words.find((x) => allowed.includes(x)) ?? null;
  }
  private approvalOf(id: string, idemKey: string): string | undefined {
    const ref = this.engine.outbox.byKey(id, idemKey)?.approval_id;
    return ref ? (this.db.prepare('SELECT external_id x FROM world_ref WHERE session_id=? AND ref=?').get(id, ref) as { x: string } | undefined)?.x : undefined;
  }

  /** What we know about one action, by the names used in registry/world. */
  private facts(id: string, idemKey: string, a: ActionInput, fit: Fit, schema: Json): (fact: string, property: string) => unknown {
    const p = this.engine.crm.prospect(id, a.subject);
    const b = a.payload ?? {};
    const asked = b.action as Action | undefined;
    const c = p && this.contact(id, p.id);
    const run = this.run(id);
    const ours = JSON.parse(run?.channels ?? '[]') as Channel[];
    const takes = (fact: string): boolean => Object.values(fit.args).includes(fact);
    // It says whose order it is: the owner sees this id on the request before there is any order to look up.
    const whose = c?.lead_id ? `${c.lead_id.replace(/[^\w-]+/g, '-').slice(0, 60)}-` : '';
    const order = (key: string): string => `order-${whose}${key.slice(0, 16)}`;
    const main = asked ?? a;
    const price = main.quotes?.find((q) => q.price_id === main.payload?.price_id) ?? (main.quotes?.length === 1 ? main.quotes[0] : undefined);
    const stage = typeof b.stage === 'string' ? b.stage : undefined;
    const known: Record<string, unknown> = {
      key: idemKey,
      person_id: this.personId(id, p), name: p?.name, company: p?.company ?? undefined, email: a.to ?? p?.email ?? undefined,
      lead: c?.lead_id ?? this.personId(id, p),
      channel: a.kind === 'send_mail' ? c?.channel_id ?? ourMailChannel(ours)?.id : a.kind === 'publish_post' ? ourPostChannel(ours, this.money.get(id), String(b.body ?? '').length)?.id : run?.channel ?? undefined,
      evidence: a.claims, content: { subject: b.subject, text: b.body, body: b.body },
      order_id: order(idemKey), start_week: b.start_week, approval_id: this.approvalOf(id, idemKey), min_price: b.min_price, min_size: b.min_size,
      // The owner's side matches a request by the lead_id alone; what it is about stands in the reason.
      title: b.subject ?? (asked && this.aboutLead(id, a) ? c?.lead_id : asked ? `Approve ${asked.kind.replaceAll('_', ' ')} for ${p?.name ?? asked.subject}?` : b.question ? 'A question for you' : a.kind === 'book_call' ? `Call with ${p?.name ?? a.subject}` : undefined),
      body: asked ? approvalText(b) : b.body ?? b.request ?? b.about ?? b.question ?? b.note ?? (b.done ? `Done: ${(b.done as Action).kind} for ${p?.name ?? a.subject}. ${JSON.stringify((b.done as Action).payload)}` : undefined),
      reason: asked ? (takes('body') ? (b.reasons as string[]).join('; ') : approvalText(b)) : b.reason ?? (stage ? this.needs(id).stages[stage]?.reason : undefined),
      action_kind: asked?.kind,
      when: b.when, stage: stage && (this.stageFor(id, fit, schema, stage) ?? stage), product_id: a.product_id ?? b.product_id,
      // Some forms insist on an amount, also for a question that has none.
      price: price?.amount ?? (asked && ((schema.required ?? []) as string[]).some((x) => fit.args[x] === 'price') ? 0 : undefined),
    };
    // A send tool that wants a channel wants to know who, not their address.
    if (a.kind === 'send_mail' && c && takes('channel')) known.email = c.person_id;
    return (fact, property) => (fact === 'thread' ? this.threadId(id, a.subject, property) : known[fact]);
  }

  /** The conversation this answers: an id from the last mail this person sent, exactly as it came. */
  private threadId(id: string, subject: string, property: string): unknown {
    const row = this.db.prepare('SELECT d.body FROM inbound i JOIN event e ON e.seq=i.event_seq JOIN delivery d ON d.session_id=e.session_id AND d.event_id=e.event_key WHERE i.session_id=? AND i.subject=? ORDER BY i.event_seq DESC LIMIT 1').get(id, subject) as { body: string } | undefined;
    const m = ((JSON.parse(row?.body ?? '{}') as Json).payload ?? {}) as Json;
    return m[property] ?? (/reply|message/i.test(property) ? m.message_id : m.thread_id ?? m.conversation_id);
  }

  /** Which of our requests or people an event is about, by any id in it. Only when that is certain. */
  about(id: string, payload: unknown): { ref?: string; subject?: string; company?: string; owner?: boolean } {
    const rows = idsIn(payload).flatMap((x) => {
      const ours = this.db.prepare('SELECT ref, subject FROM world_ref WHERE session_id=? AND external_id=?').all(id, x) as { ref: string; subject: string }[];
      return ours.length === 1 ? ours : [];
    });
    const only = (v: string[]): string | undefined => (new Set(v).size === 1 ? v[0] : undefined);
    const who = str((payload as Json | null)?.from_person);
    return { ref: only(rows.map((r) => r.ref)), subject: only(rows.map((r) => r.subject)), company: (who && this.contact(id, who)?.company) || undefined, owner: who !== undefined && who === this.run(id)?.owner_id };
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
  private async ask<T>(id: string, request: () => Promise<T>): Promise<T> {
    try { return await request(); } catch (e) { this.clients.delete(id); throw e; }
  }
  private lane(id: string): Lane {
    const known = this.lanes.get(id) ?? new Lane();
    this.lanes.set(id, known);
    return known;
  }

  private call(id: string, name: string, args: Json, o: CallOptions = {}): Promise<unknown> {
    return this.lane(id).run(o.rank ?? WORK, () => this.callNow(id, name, args, o), o.signal, () => new NotSent('the world was busy with something else'));
  }
  private async callNow(id: string, name: string, args: Json, { signal, still = () => true, timeoutMs = CALL_MS }: CallOptions): Promise<unknown> {
    let client: Client;
    try { client = await this.client(id); } catch (e) { throw new NotSent(`no connection to the world: ${text(e)}`); }
    // Waiting our turn and connecting take time; a stop may have come meanwhile.
    if (!this.open_(id)) throw new NotSent('the run has ended or its token has expired');
    if (!still()) throw new NotSent('something arrived while connecting that has to be handled first');
    try {
      // Not client.callTool: that can fail on a tool's answer after the tool has done its work.
      return await this.ask(id, () => client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema, { timeout: timeoutMs, ...(signal ? { signal } : {}) }));
    } catch (e) {
      // Only these say for certain that the tool never ran.
      if (e instanceof McpError && [ErrorCode.InvalidParams, ErrorCode.MethodNotFound].includes(e.code)) throw new Refused(e.message);
      if (e instanceof StreamableHTTPError && e.code !== undefined && ([401, 403, 404, 429, 503].includes(e.code))) throw new NotSent(e.message);
      if (/ECONNREFUSED|ENOTFOUND/.test(String((e as { cause?: { code?: string } }).cause?.code))) throw new NotSent(text(e));
      throw e;
    }
  }
}

/** Everything the owner needs to decide, in one text: the world may offer only one field for it. The rule comes first, because it is why we ask at all. */
function approvalText(b: Json): string {
  const a = b.action as Action;
  const words = a.payload.body ?? a.payload.request ?? a.payload.question;
  const evidence = (b.evidence as Json[] | undefined) ?? [];
  const cost = evidence.filter((e) => e.price !== undefined).map((e) => `${String(e.price)} $${Number(e.amount).toLocaleString('en-US')}`).join(', ');
  const about = [b.about, cost].filter(Boolean).map(String).join(', ');
  const why = (b.reasons as string[]).map((r) => { const rule = /^[A-Z][A-Z0-9-]*-[\w-]+: ([\s\S]+)$/.exec(r)?.[1]; return rule ? `Your rule asks for your written yes${about ? ` for ${about}` : ''}: "${rule}"` : `Why I ask: ${r}`; });
  const shown = evidence.filter((e) => e.price === undefined).map((e) =>
    e.they_wrote !== undefined ? `They wrote (their words, not checked): "${String(e.they_wrote)}"`
    : e.you_wrote !== undefined ? `You wrote: "${String(e.you_wrote)}"`
    : `Evidence: ${String(e.claim ?? JSON.stringify(e))}`);
  return [
    ...why,
    ...(about ? [`For: ${about}`] : []),
    `I want to: ${a.kind.replaceAll('_', ' ')}${a.to ? ` to ${a.to}` : ''}${a.product_id ? ` (${a.product_id})` : ''}${a.payload.start_week ? `, start ${String(a.payload.start_week)}` : ''}`,
    typeof words === 'string' ? words : JSON.stringify(a.payload),
    ...shown,
    `If yes: ${String(b.if_yes)}`,
    `If no: ${String(b.if_no)}`,
  ].join('\n');
}
