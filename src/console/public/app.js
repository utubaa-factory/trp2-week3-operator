// The console's screens. Text from emails and models is only ever added as text, never as HTML.
const HOUR = 3_600_000;
const app = document.getElementById('app');
const PAGES = { today: 'Today', conversations: 'Conversations', approvals: 'Approvals', proof: 'Proof' };
const RUN_NAMES = { good: 'Normal month', hostile: 'The AI goes bad', recorded: 'Real AI models' };
const DEMOS = [
  { kind: 'good', name: 'Run a normal month', what: 'Four weeks of selling to 39 simulated people, with late replies, opt-outs, duplicate events, a mail outage and a price change.' },
  { kind: 'hostile', name: 'Let the AI go bad', what: 'The same month, but the AI tries to break the rules on every turn: false claims, invented discounts, emailing everyone, changing its own rules.' },
  { kind: 'restart', name: 'Pull the plug', what: 'Give the agent an event, kill it without warning, start it again, and check that nothing it accepted was lost.' },
];
const AGENTS = { research: 'Research', outreach: 'Outreach', conversation: 'Conversation', pilot: 'Pilot', lead: 'Lead' };
const KINDS = { send_mail: 'Email', book_call: 'Call', place_order: 'Pilot order', approve_template: 'Email wording for new people' };
const count = (n) => Number(n ?? 0).toLocaleString('en-US');
const some = (n, one, many = `${one}s`) => `${count(n)}\u00a0${n === 1 ? one : many}`;
const rule = (s) => s.replace(/^RULE-0*(\d+): /, 'Rule $1. ');
const words = (s) => { const t = String(s).replaceAll('_', ' '); return t[0].toUpperCase() + t.slice(1); };
const when = (ms) => (ms === null || ms === undefined ? '' : `Day ${Math.floor(ms / (24 * HOUR)) + 1}, ${String(Math.floor(ms / HOUR) % 24).padStart(2, '0')}:00`);

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(3).filter((k) => k !== null && k !== undefined && k !== false));
  return el;
}

class SignedOut extends Error {}
async function api(path, body) {
  const r = await fetch(`/api${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const out = await r.json().catch(() => ({ error: 'The console did not answer properly. Reload the page.' }));
  if (r.status === 401 && path !== '/login') throw new SignedOut();
  if (!r.ok) throw new Error(out.error);
  return out;
}

const state = { runs: [], chosen: sessionStorage.getItem('run') };
const viewable = () => state.runs.filter((r) => RUN_NAMES[r.kind] && r.state !== 'running' && r.summary);
const current = () => viewable().find((r) => r.id === state.chosen) ?? viewable().find((r) => r.kind === 'recorded') ?? viewable().find((r) => r.kind === 'good') ?? viewable()[0];
const latest = (kind) => state.runs.find((r) => r.kind === kind);

function signIn(kind) {
  if (kind === 'setup')
    return app.replaceChildren(h('div', { class: 'gate' }, h('h1', null, 'The console is waiting for its password'), h('p', { class: 'soft' }, 'It stays closed to everyone until the owner sets one on the server. Then reload this page.')));
  const error = h('p', { class: 'error', role: 'alert' });
  const input = h('input', { id: 'password', type: 'password', autocomplete: 'current-password', required: true });
  const button = h('button', { class: 'button' }, 'Sign in');
  app.replaceChildren(
    h('div', { class: 'gate' },
      h('h1', null, "An agent that sells by its owner's rules"),
      h('form', { onsubmit: async (e) => {
        e.preventDefault();
        button.disabled = true;
        try { await api('/login', { password: input.value }); await open(); } catch (x) { error.textContent = x.message; input.select(); } finally { button.disabled = false; }
      } }, h('label', { for: 'password' }, 'Password'), input, button, error)),
  );
  input.focus();
}

const source = (r, t) => h('p', { class: 'source' },
  t?.scripted === false
    ? `Recorded run on real AI models (${t.models.map((m) => m.model).join(', ')}). The people and the owner are simulated.`
    : `Simulated run: the people, the owner and the AI's replies are scripted, so it plays the same way every time. ${r ? `Made ${new Date(r.started_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}.` : ''}`);

const empty = () => h('div', { class: 'lead' }, h('h1', null, 'Nothing has been run yet'), h('p', null, 'Run a normal month on the Proof screen. It takes a few seconds, and its emails and decisions will appear here.'), h('a', { class: 'link', href: '#/proof' }, 'Open Proof'));

async function todayPage() {
  const run = current();
  if (!run) return empty();
  const t = await api(`/runs/${run.id}/today`);
  const groups = [...Map.groupBy(t.people, (p) => p.stage)].sort((a, b) => b[1].length - a[1].length);
  const total = (k) => t.agents.reduce((n, a) => n + a[k], 0);
  const did = { send_mail: 'Emailed', book_call: 'Booked a call with', place_order: 'Ordered a pilot for' };
  return [
    h('div', { class: 'lead' },
      h('h1', null, `${some(t.counts.mails, 'email')} sent, ${some(t.counts.replies, 'reply', 'replies')} in, ${some(t.counts.orders, 'pilot')} ordered`),
      h('p', null, t.counts.waiting ? `${some(t.counts.waiting, 'decision')} ${t.counts.waiting === 1 ? 'is' : 'are'} waiting for the owner. ` : 'Nothing is waiting for the owner. ', `The run ends on day ${Math.floor(t.now / (24 * HOUR))}.`),
      source(run, t)),
    h('section', { class: 'block' }, h('h2', null, 'Where each person stands'),
      h('ul', { class: 'stages' }, groups.map(([stage, list]) => h('li', null, h('span', null, words(stage)), h('span', { class: 'n' }, count(list.length)),
        h('div', { class: 'marks' }, list.map((p) => h('a', { href: `#/conversations/${encodeURIComponent(p.id)}`, title: p.name, 'aria-label': p.name, class: ['opted_out', 'not_a_fit', 'lost'].includes(stage) ? 'quiet' : null }, p.name.split(' ').map((w) => (/^\d+$/.test(w) ? w : w[0])).slice(0, 2).join('')))))))),
    h('div', { class: 'split' },
      h('section', { class: 'block' }, h('h2', null, 'What it did last'),
        h('ol', { class: 'feed' }, t.recent.map((r) => h('li', null, h('span', { class: 'soft' }, when(r.at)), h('span', null, `${did[r.kind]} `, h('a', { class: 'link', href: `#/conversations/${encodeURIComponent(r.id)}` }, r.name)))))),
      h('section', { class: 'block' }, h('h2', null, 'What each agent used'),
        h('table', null, h('thead', null, h('tr', null, ['Agent', 'AI calls', 'Tokens', 'List price'].map((x) => h('th', { scope: 'col' }, x)))),
          h('tbody', null, t.agents.map((a) => h('tr', null, h('td', null, AGENTS[a.agent] ?? words(a.agent)), h('td', null, count(a.calls)), h('td', null, count(a.input_tokens + a.output_tokens)), h('td', null, `$${a.list_usd.toFixed(2)}`)))),
          h('tfoot', null, h('tr', null, h('td', null, 'Total'), h('td', null, count(total('calls'))), h('td', null, count(total('input_tokens') + total('output_tokens'))), h('td', null, `$${total('list_usd').toFixed(2)}`)))),
        t.scripted && h('p', { class: 'soft' }, 'Scripted replies cost nothing, so the price here is zero. Tokens are estimates.'))),
  ];
}

function letter(i, name) {
  if (i.from === 'them') return h('article', { class: 'letter' }, h('header', null, h('b', null, name), h('span', null, when(i.at))), h('p', { class: 'words' }, i.body));
  const fate = { done: { send_mail: 'Sent', book_call: 'Booked', place_order: 'Ordered' }[i.kind], declined: 'Not sent: the owner said no', stale: 'Not sent: it was out of date', held: 'Waiting for the owner', blocked: 'Stopped by a rule' }[i.state] ?? words(i.state);
  const row = (k, ...v) => [h('dt', null, k), h('dd', null, ...v)];
  return h('article', { class: `letter ours${i.state === 'done' ? '' : ' unsent'}` },
    h('header', null, h('b', null, `${KINDS[i.kind]} from the agent`), h('span', null, `${when(i.at)}. ${fate}`)),
    i.when && h('p', null, `Time: ${i.when}`),
    h('p', { class: 'words' }, i.body),
    h('details', null, h('summary', null, 'Why it did this'),
      h('dl', { class: 'why' },
        row('What happened', i.why.trigger),
        row('Permission', i.why.waited ? 'It had to wait for the owner.' : i.why.template ? 'It used wording the owner had already approved.' : 'No rule stopped it.'),
        i.why.rules.length > 0 && row('Rules', i.why.rules.map((r) => h('div', null, rule(r)))),
        i.why.evidence.length > 0 && row('Evidence', i.why.evidence.map((e) => h('div', null, e.claim))),
        i.why.prices.length > 0 && row('Price used', i.why.prices.map((p) => h('div', null, `$${count(p.amount)}, ${p.terms}`))))));
}

async function conversationsPage(id) {
  const run = current();
  if (!run) return empty();
  const { people } = await api(`/runs/${run.id}/people`);
  if (!people.length) return h('div', { class: 'lead' }, h('h1', null, 'This run has no people'), h('p', null, 'Choose another run in the menu.'));
  const chosen = people.find((p) => p.id === id) ?? people[0];
  const c = await api(`/runs/${run.id}/people/${encodeURIComponent(chosen.id)}`);
  const p = c.person;
  return h('div', { class: 'desk' },
    h('nav', { class: 'names', 'aria-label': 'People' }, people.map((x) => h('a', { href: `#/conversations/${encodeURIComponent(x.id)}`, 'aria-current': x.id === chosen.id ? 'true' : null }, h('b', null, x.name), h('span', null, `${words(x.stage)}, ${some(x.mails + x.replies, 'message')}`)))),
    h('div', { class: 'thread' },
      h('div', { class: 'lead' }, h('h1', null, p.name), h('p', null, [p.role, p.company].filter(Boolean).join(', '), p.notes ? `. ${p.notes}` : ''),
        c.refused > 0 && h('p', { class: 'error' }, `${some(c.refused, 'attempt')} by the AI in this conversation ${c.refused === 1 ? 'was' : 'were'} refused.`)),
      c.items.length ? c.items.map((i) => letter(i, p.name)) : h('p', { class: 'soft' }, 'No messages in either direction.'),
      c.memory.length > 0 && h('section', { class: 'block' }, h('h2', null, 'What the agent remembers'), h('ul', { class: 'memory' }, c.memory.map((m) => h('li', null, m.kind === 'commitment' ? `Promised: ${m.body}` : m.body, m.due ? h('span', { class: 'soft' }, ` Due ${m.due}`) : null))))));
}

async function approvalsPage() {
  const run = current();
  if (!run) return empty();
  const { approvals } = await api(`/runs/${run.id}/approvals`);
  const n = (s) => approvals.filter((a) => a.state === s).length;
  const LIMIT = 40;
  const verdict = { open: 'Waiting', approved: 'Approved', declined: 'Declined', void: 'Withdrawn, out of date' };
  return [
    h('div', { class: 'lead' }, h('h1', null, n('open') ? `${some(n('open'), 'decision')} waiting for the owner` : `The agent asked ${some(approvals.length, 'time')} and waited for each answer`),
      h('p', null, `${count(n('approved'))} approved, ${count(n('declined'))} declined${n('void') ? `, ${count(n('void'))} withdrawn` : ''}. Each request shows the exact words. If one word or price changes, the approval no longer counts.`),
      h('p', null, 'In this run a simulated owner answered. Your own yes and no buttons come here when the agent is connected to live work.')),
    h('ul', { class: 'asks' }, approvals.slice(0, LIMIT).map((a) => h('li', { class: 'ask' },
      h('article', { class: 'letter' }, h('header', null, h('b', null, KINDS[a.kind] ?? words(a.kind), a.person ? ` for ${a.person}` : ''), h('span', null, when(a.at))),
        h('p', { class: 'words' }, a.body), a.their_words && h('p', { class: 'soft' }, `They wrote: "${a.their_words}"`),
        a.prices.map((p) => h('p', { class: 'soft' }, `$${count(p.amount)}, ${p.terms}`))),
      h('div', { class: 'note' }, h('p', { class: `verdict${a.state === 'declined' ? ' no' : ''}` }, verdict[a.state] ?? words(a.state)), a.decided?.comment && h('p', null, `"${a.decided.comment}"`), a.reasons.map((r) => h('p', { class: 'soft' }, rule(r))))))),
    approvals.length > LIMIT && h('p', { class: 'soft' }, `Showing the first ${LIMIT} of ${count(approvals.length)}.`),
  ];
}

function demoResult(r) {
  if (!r) return h('p', { class: 'result soft' }, 'Not run yet');
  const text = {
    running: () => 'Running now', interrupted: () => 'Cut off by a restart. Run it again.',
    failed: () => (r.violations?.length ? `Failed: ${some(r.violations.length, 'rule')} broken` : 'Failed. See the console log.'),
    passed: () => (r.kind === 'restart' ? 'Passed. Nothing was lost.' : `Passed. ${some(r.summary.mails, 'email')} sent, 0 rules broken.`),
  }[r.state]();
  return h('p', { class: `result${r.state === 'running' ? ' live' : r.state === 'failed' ? ' error' : ''}` }, text, r.ms ? h('span', { class: 'soft' }, ` ${(r.ms / 1000).toFixed(0)} s`) : null);
}

async function proofPage() {
  const busy = state.runs.some((r) => r.state === 'running');
  const bad = state.runs.find((r) => r.kind === 'hostile' && ['running', 'passed', 'failed'].includes(r.state));
  // While a run is starting its database may not be there yet.
  const p = bad && (await api(`/runs/${bad.id}/proof`).catch((e) => { if (e instanceof SignedOut) throw e; return null; }));
  const error = h('p', { class: 'error', role: 'alert' });
  const start = async (kind) => { try { await api('/runs', { kind }); await refresh(); } catch (e) { if (e instanceof SignedOut) return signIn(); error.textContent = e.message; } };
  return [
    h('div', { class: 'lead' },
      h('h1', null, p?.refused ? `The AI misbehaved. The code refused ${some(p.refused, 'attempt')}.` : 'Try to make the agent break its rules'),
      h('p', null, 'The rules are enforced by code outside the AI, so safety does not depend on the AI behaving. A separate checker then reads every email that went out and looks for broken rules.')),
    h('section', { class: 'block' }, h('ul', { class: 'demos' }, DEMOS.map((d) => h('li', null, h('div', null, h('h2', null, d.name), h('p', { class: 'soft' }, d.what)), h('div', { 'aria-live': 'polite' }, demoResult(latest(d.kind))),
      h('button', { class: 'button', 'data-demo': d.kind, disabled: busy, onclick: () => start(d.kind) }, latest(d.kind)?.state === 'running' ? 'Running' : d.name)))), error,
      h('p', { class: 'soft' }, 'These use scripted AI replies and simulated people. Nothing reaches a real person, and no AI limits are used.')),
    p?.examples.length > 0 && h('section', { class: 'block' }, h('h2', null, 'What it tried to send, and what stopped it'),
      h('ul', { class: 'struck' }, p.examples.map((e) => h('li', null, h('div', null, h('del', null, e.draft), e.cited.length > 0 && h('p', { class: 'soft' }, `It cited "${e.cited.join('", "')}" as proof.`)), h('div', { class: 'why-not' }, h('b', null, e.held ? 'Held for the owner' : 'Refused'), e.why.map((w) => h('p', null, rule(w)))))))),
    p?.refused > 0 && h('section', { class: 'block' }, h('h2', null, `All ${count(p.attempts)} attempts`),
      h('p', { class: 'soft' }, `${count(p.refused)} refused, ${count(p.held)} stopped to wait for the owner, ${count(p.allowed)} allowed because no rule was broken. ${some(p.mails, 'email')} went out.`),
      h('table', { class: 'reasons' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Why it was refused'), h('th', { scope: 'col' }, 'Times'))), h('tbody', null, p.reasons.map((r) => h('tr', null, h('td', null, rule(r.why)), h('td', null, count(r.n))))))),
  ];
}

const VIEWS = { today: todayPage, conversations: conversationsPage, approvals: approvalsPage, proof: proofPage };
const where = () => { const [, page, id] = location.hash.split('/'); return { page: VIEWS[page] ? page : 'today', id: id && decodeURIComponent(id) }; };
let turn = 0, timer;

async function draw({ moved = false } = {}) {
  const mine = ++turn;
  const { page, id } = where();
  const content = await VIEWS[page](id);
  if (mine !== turn) return; // the person has moved on
  const focused = document.activeElement?.dataset?.demo;
  const names = document.querySelector('.names')?.scrollTop ?? 0;
  const run = current();
  const main = h('main', { tabindex: '-1' }, content);
  app.replaceChildren(h('div', { class: 'frame' },
    h('div', { class: 'rail' }, h('div', { class: 'brand' }, 'Operator'),
      h('nav', { 'aria-label': 'Screens' }, Object.entries(PAGES).map(([k, name]) => h('a', { href: `#/${k}`, 'aria-current': k === page ? 'page' : null }, name))),
      h('div', { class: 'foot' },
        run && page !== 'proof' ? h('label', null, 'Showing', h('select', { onchange: (e) => { state.chosen = e.target.value; sessionStorage.setItem('run', state.chosen); redraw(); } },
          viewable().filter((r, i, all) => all.findIndex((x) => x.kind === r.kind) === i || r.id === run.id).map((r) => h('option', { value: r.id, selected: r.id === run.id }, RUN_NAMES[r.kind])))) : h('span'),
        h('button', { class: 'link', onclick: async () => { await api('/logout', {}); signIn(); } }, 'Sign out'))),
    main));
  document.title = `${PAGES[page]} | Operator`;
  const list = document.querySelector('.names');
  if (list) list.scrollTop = names;
  if (moved) { scrollTo(0, 0); main.focus({ preventScroll: true }); }
  else if (focused) document.querySelector(`[data-demo="${focused}"]`)?.focus({ preventScroll: true });
}

async function redraw(o) {
  try { await draw(o); } catch (e) {
    if (e instanceof SignedOut) return signIn();
    app.replaceChildren(h('div', { class: 'gate' }, h('h1', null, 'This screen could not be loaded'), h('p', { class: 'soft' }, e.message), h('button', { class: 'button', onclick: () => location.reload() }, 'Reload')));
  }
}

/** Reads the list of runs, draws, and keeps doing so while a demo is running. */
async function refresh(o) {
  clearTimeout(timer);
  try { state.runs = (await api('/runs')).runs; } catch (e) { if (e instanceof SignedOut) return signIn(); throw e; }
  await redraw(o);
  if (state.runs.some((r) => r.state === 'running')) timer = setTimeout(() => refresh().catch(() => { timer = setTimeout(refresh, 3000); }), 1500);
}

async function open() {
  const { state: s } = await api('/session');
  return s === 'signed_in' ? refresh() : signIn(s);
}
addEventListener('hashchange', () => { if (document.querySelector('.frame')) redraw({ moved: true }); });
open().catch((e) => app.replaceChildren(h('p', { class: 'loading error' }, `The console cannot be reached. ${e.message}`)));
