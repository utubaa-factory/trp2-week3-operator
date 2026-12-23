import type { ModelMessage } from 'ai';

/**
 * The conversation so far, in a form any provider accepts. The next turn may go to another model than the last one did.
 * Reasoning is left out: it is private to the model that wrote it, and Groq rejects it. Tool calls and results stay.
 * `foreignSignature`: Gemini wants the first call of each message signed; calls another model made get this stand-in.
 */
export function portable(messages: ModelMessage[], foreignSignature?: string): ModelMessage[] {
  return messages.flatMap((m): ModelMessage[] => {
    if (m.role !== 'assistant' || typeof m.content === 'string') return [m];
    const content = m.content.filter((p) => p.type !== 'reasoning');
    if (content.length === 0) return [];
    const at = content.findIndex((p) => p.type === 'tool-call');
    const call = content[at];
    if (foreignSignature && call?.type === 'tool-call' && !Object.values(call.providerOptions ?? {}).some((o) => o.thoughtSignature))
      content[at] = { ...call, providerOptions: { ...call.providerOptions, google: { thoughtSignature: foreignSignature } } };
    return [{ ...m, content }];
  });
}
