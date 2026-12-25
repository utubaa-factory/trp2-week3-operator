import type { ModelMessage } from 'ai';
import { GaveUp, type Decision } from '../engine.ts';
import { sha256 } from '../hash.ts';
import { BadAnswer, type Model, type ModelReply } from '../model/model.ts';
import type { Agent } from '../registry/schemas.ts';
import { buildContext, shorten } from './context.ts';
import { mergeDecisions, TOOLBOX, type RunContext, type ToolOutcome } from './tools.ts';

/** Resolves `extends`: a base's instructions come first and cannot be dropped by the agent that builds on it. */
export function resolveAgent(ctx: RunContext, id: string): Agent {
  const chain: Agent[] = [];
  for (let next: string | undefined = id; next; ) {
    if (chain.some((a) => a.id === next)) throw new Error(`agent ${id} extends itself`);
    const a: Agent = ctx.engine.registry.one(ctx.event.session_id, 'agents', next, ctx.now);
    chain.unshift(a);
    next = a.extends;
  }
  const agent = chain.at(-1)!;
  const missing = agent.tools.filter((t) => !TOOLBOX[t]);
  if (missing.length) throw new Error(`agent ${id} lists unknown tools: ${missing.join(', ')}`);
  return { ...agent, instructions: chain.map((a) => a.instructions).join('\n\n') };
}

/**
 * The one loop every agent runs in. Nothing a tool does here is final: effects are collected and stored together with
 * the event, so a crash or an error part-way leaves no half-finished work. Each model turn is saved first, so a retry
 * replays it instead of paying again. An answer that may not be used is saved too: the next try goes to another model, says
 * what was wrong, and has more room if the last one was cut off. After too many the event is parked for the owner.
 * `missing` says what is still needed before the work counts as done, or nothing.
 */
export async function runAgent(ctx: RunContext, id: string, trigger: string, model: Model, missing: (d: Decision) => string | undefined = () => undefined): Promise<Decision> {
  const { engine, event } = ctx;
  const agent = resolveAgent(ctx, id);
  const table = engine.registry.one(event.session_id, 'models', 'models', ctx.now);
  const built = buildContext(engine, agent, event.session_id, ctx.now, ctx.subject);
  const system = `Role: ${agent.role}\nGoal: ${agent.goal}\n\n${agent.instructions}`;
  const messages: ModelMessage[] = [{ role: 'user', content: `${built.text}\n\n# trigger\n${shorten(trigger, agent.max_trigger_tokens)}` }];
  const tools = agent.tools.map((name) => ({ name, description: TOOLBOX[name]!.description, input: TOOLBOX[name]!.input }));
  const effects = new Map<string, Decision>();

  const badModels: string[] = [];
  let cuts = 0;
  let unsettled = false;
  const unusable = (reply: ModelReply, why: string): void => {
    badModels.push(reply.model);
    if (badModels.length >= table.bad_answer_tries) throw new GaveUp(`${badModels.length} model answers could not be used, the last because ${why}`);
  };

  // A bad answer does not use up a turn.
  for (let turn = 1; turn <= agent.max_turns + badModels.length; turn++) {
    const inputHash = sha256([system, messages, agent.tools]);
    const saved = engine.db.prepare('SELECT reply FROM step WHERE event_seq=? AND agent=? AND turn=? AND input_hash=?').get(event.seq, id, turn, inputHash) as { reply: string } | undefined;
    let reply: ModelReply;
    if (saved) reply = JSON.parse(saved.reply) as ModelReply;
    else {
      try {
        reply = await model.generate(agent.model_role, { agent: id, system, messages, tools, maxOutputTokens: agent.max_output_tokens * 2 ** cuts, avoid: badModels }, table);
      } catch (e) {
        if (!(e instanceof BadAnswer)) throw e;
        reply = { model: e.model, text: '', toolCalls: [], messages: [], inputTokens: e.inputTokens, outputTokens: e.outputTokens, listUsd: e.listUsd, bad: { why: e.message, cutOff: e.cutOff } };
      }
      engine.db
        .prepare('INSERT INTO step (event_seq,agent,turn,input_hash,reply,model,manifest,input_tokens,output_tokens,list_usd,at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(event.seq, id, turn, inputHash, JSON.stringify(reply), reply.model, JSON.stringify(built.manifest), reply.inputTokens, reply.outputTokens, reply.listUsd, new Date().toISOString());
    }

    const note = (r: { tool: string; input: unknown; ok: boolean; message: string }[]) => engine.db
      .prepare('UPDATE step SET tool_results=? WHERE event_seq=? AND agent=? AND turn=? AND input_hash=?')
      .run(JSON.stringify(r), event.seq, id, turn, inputHash);
    if (reply.bad) {
      note([{ tool: '(unusable answer)', input: null, ok: false, message: reply.bad.why }]);
      if (reply.bad.cutOff) cuts++;
      unusable(reply, reply.bad.why);
      messages.push({ role: 'user', content: `The last answer could not be used: ${reply.bad.why}. Answer again with complete tool calls${reply.bad.cutOff ? ', and keep them shorter' : ''}.` });
      continue;
    }

    const results = reply.toolCalls.map((call) => {
      const outcome = runTool(ctx, agent, call.name, call.input);
      // The same call again, in a later turn, is one effect.
      if (outcome.effect) effects.set(TOOLBOX[call.name]!.single ? call.name : `${call.name}/${sha256(call.input)}`, outcome.effect);
      return { call, outcome };
    });
    note(results.map((r) => ({ tool: r.call.name, input: r.call.input, ok: r.outcome.ok, message: r.outcome.message })));
    const malformed = results.find((r) => r.outcome.malformed);
    if (malformed && results.every((r) => !r.outcome.ok)) unusable(reply, malformed.outcome.message);
    const allOk = results.length > 0 && results.every((r) => r.outcome.ok);
    const needs = allOk ? missing(mergeDecisions([...effects.values()])) : undefined;
    if (allOk && !needs) return mergeDecisions([...effects.values()]);
    unsettled = allOk;

    messages.push(...reply.messages);
    if (results.length === 0) messages.push({ role: 'user', content: 'Use your tools. If nothing should be done, call no_action.' });
    else
      messages.push({
        role: 'tool',
        content: results.map(({ call, outcome }) => ({ type: 'tool-result' as const, toolCallId: call.id, toolName: call.name, output: { type: 'text' as const, value: outcome.message } })),
      });
    if (needs) messages.push({ role: 'user', content: needs });
  }
  // Everything asked for was done, only the outcome is missing: the caller hands that to the owner.
  if (unsettled) return mergeDecisions([...effects.values()]);
  // Out of turns: keep what was accepted, and make sure a person knows the rest did not happen.
  return mergeDecisions([
    ...effects.values(),
    { actions: [{ kind: 'notify_owner', subject: ctx.subject ?? 'owner', step: `stuck/${event.event_key}`, payload: { note: `The ${id} agent could not finish ${JSON.stringify(event.body.type ?? 'an event')} within its rules.` } }] },
  ]);
}

function runTool(ctx: RunContext, agent: Agent, name: string, input: unknown): ToolOutcome {
  const tool = TOOLBOX[name];
  if (!tool || !agent.tools.includes(name)) return { ok: false, message: `refused: ${name} is not one of your tools` };
  const parsed = tool.input.safeParse(input);
  if (!parsed.success) return { ok: false, malformed: true, message: `invalid input: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}` };
  try {
    return tool.run({ ...ctx, tools: agent.tools }, parsed.data);
  } catch (e) {
    return { ok: false, message: `refused: ${e instanceof Error ? e.message : String(e)}` };
  }
}
