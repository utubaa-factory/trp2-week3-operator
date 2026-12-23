import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, generateText, tool, type ModelMessage, type ToolSet } from 'ai';
import { ProviderBusy, type CallOne } from './model.ts';

/** One real model call through the AI SDK. Tools have no `execute`: only our executor runs them. */
export const callLive: CallOne = async (m, req) => {
  const provider = createOpenAICompatible({ name: m.provider, baseURL: m.base_url, apiKey: m.api_key });
  const tools: ToolSet = Object.fromEntries(req.tools.map((t) => [t.name, tool({ description: t.description, inputSchema: t.input })]));
  try {
    const r = await generateText({
      model: provider.chatModel(m.model),
      instructions: req.system,
      messages: req.messages,
      tools,
      toolChoice: 'required',
      maxOutputTokens: req.maxOutputTokens,
      maxRetries: 0, // the router decides whether to wait or move on
      abortSignal: AbortSignal.timeout(45_000),
    });
    return {
      text: r.text,
      toolCalls: r.toolCalls.map((c) => ({ id: c.toolCallId, name: c.toolName, input: c.input as unknown })),
      messages: r.response.messages as ModelMessage[],
      inputTokens: r.usage.inputTokens ?? 0,
      outputTokens: r.usage.outputTokens ?? 0,
    };
  } catch (e) {
    // The provider's own words say which limit or rule was hit. Account ids do not belong in our records.
    const why = APICallError.isInstance(e) ? `HTTP ${e.statusCode}: ${(e.responseBody ?? e.message).replace(/\borg_\w+/g, 'org_…').replace(/\s+/g, ' ').slice(0, 400)}` : '';
    if (APICallError.isInstance(e) && (e.statusCode === 429 || (e.statusCode ?? 0) >= 500)) {
      const after = Number(e.responseHeaders?.['retry-after']);
      throw new ProviderBusy(Number.isFinite(after) && after > 0 ? after * 1000 : null, why);
    }
    if (why) throw new Error(why, { cause: e });
    throw e;
  }
};
