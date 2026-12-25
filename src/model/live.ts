import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, generateText, tool, ToolChoiceViolationError, type ModelMessage, type ToolSet } from 'ai';
import { BadAnswer, ProviderBusy, type CallOne } from './model.ts';

/** Any other finish means the reply may be incomplete, however complete it looks. */
const NORMAL = ['stop', 'tool-calls'];

/** One real model call through the AI SDK. Tools have no `execute`: only our executor runs them. */
export const callLive: CallOne = async (m, req) => {
  const provider = createOpenAICompatible({ name: m.provider, baseURL: m.base_url, apiKey: m.api_key });
  const tools: ToolSet = Object.fromEntries(req.tools.map((t) => [t.name, tool({ description: t.description, inputSchema: t.input })]));
  // A model that thinks first does so inside the same limit, so its thinking gets room of its own.
  const limit = req.maxOutputTokens + (m.thinking_tokens ?? 0);
  try {
    const r = await generateText({
      model: provider.chatModel(m.model),
      instructions: req.system,
      messages: req.messages,
      tools,
      toolChoice: 'required',
      maxOutputTokens: limit,
      ...(m.reasoning_effort ? { providerOptions: { [m.provider]: { reasoningEffort: m.reasoning_effort } } } : {}),
      maxRetries: 0, // the router decides whether to wait or move on
      abortSignal: AbortSignal.timeout(45_000),
    });
    const input = r.usage.inputTokens ?? 0;
    // Gemini bills thinking as output but shows it only in the total.
    const output = Math.max(r.usage.outputTokens ?? 0, Number(r.usage.raw?.total_tokens ?? 0) - input);
    if (!NORMAL.includes(r.finishReason)) throw new BadAnswer(r.finishReason === 'length' ? `the reply was cut off at its limit of ${limit} tokens` : `the reply did not finish normally (${r.finishReason})`, r.finishReason === 'length', input, output);
    if (r.toolCalls.length === 0) throw new BadAnswer('the reply called no tool', false, input, output);
    return {
      text: r.text,
      toolCalls: r.toolCalls.map((c) => ({ id: c.toolCallId, name: c.toolName, input: c.input as unknown })),
      messages: r.response.messages as ModelMessage[],
      inputTokens: input,
      outputTokens: output,
    };
  } catch (e) {
    if (e instanceof BadAnswer) throw e;
    if (ToolChoiceViolationError.isInstance(e)) throw new BadAnswer(e.finishReason === 'length' ? `the reply was cut off at its limit of ${limit} tokens before a tool call` : 'the reply called no tool', e.finishReason === 'length');
    // The provider's own words say which limit or rule was hit. Account ids do not belong in our records.
    const why = APICallError.isInstance(e) ? `HTTP ${e.statusCode}: ${(e.responseBody ?? e.message).replace(/\b(org|user)_\w+/g, "$1_…").replace(/\s+/g, ' ').slice(0, 400)}` : '';
    // Groq checks the call itself and refuses a malformed one: the model's mistake, not the provider's.
    if (APICallError.isInstance(e) && e.statusCode === 400 && /tool_use_failed/.test(e.responseBody ?? '')) throw new BadAnswer(why, false);
    if (APICallError.isInstance(e) && (e.statusCode === 429 || (e.statusCode ?? 0) >= 500)) {
      const after = Number(e.responseHeaders?.['retry-after']);
      throw new ProviderBusy(Number.isFinite(after) && after > 0 ? after * 1000 : null, why);
    }
    if (why) throw new Error(why, { cause: e });
    throw e;
  }
};
