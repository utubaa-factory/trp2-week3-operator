import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, generateText, tool, ToolChoiceViolationError, type ModelMessage, type ToolSet } from 'ai';
import { ProviderBusy, type CallOne } from './model.ts';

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
    return {
      text: r.text,
      toolCalls: r.toolCalls.map((c) => ({ id: c.toolCallId, name: c.toolName, input: c.input as unknown })),
      messages: r.response.messages as ModelMessage[],
      inputTokens: input,
      // Gemini bills thinking as output but shows it only in the total.
      outputTokens: Math.max(r.usage.outputTokens ?? 0, Number(r.usage.raw?.total_tokens ?? 0) - input),
    };
  } catch (e) {
    if (ToolChoiceViolationError.isInstance(e) && e.finishReason === 'length') throw new Error(`the reply was cut off at its limit of ${limit} tokens before a tool call`, { cause: e });
    // The provider's own words say which limit or rule was hit. Account ids do not belong in our records.
    const why = APICallError.isInstance(e) ? `HTTP ${e.statusCode}: ${(e.responseBody ?? e.message).replace(/\b(org|user)_\w+/g, "$1_…").replace(/\s+/g, ' ').slice(0, 400)}` : '';
    if (APICallError.isInstance(e) && (e.statusCode === 429 || (e.statusCode ?? 0) >= 500)) {
      const after = Number(e.responseHeaders?.['retry-after']);
      throw new ProviderBusy(Number.isFinite(after) && after > 0 ? after * 1000 : null, why);
    }
    if (why) throw new Error(why, { cause: e });
    throw e;
  }
};
