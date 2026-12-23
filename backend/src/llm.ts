import { Config } from './config';
import * as usage from './usage';

export type LLMProvider = 'nemotron' | 'cerebras' | 'gemini' | 'groq' | 'anthropic' | 'heuristic';

// Carries the provider's HTTP status so callers can tell "this key is wrong"
// (401/403) from "this key is fine but out of quota right now" (429).
export class LLMError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /**
     * How long the provider says to wait, in ms, when it tells us.
     *
     * This matters because a 429 is two different situations wearing the same
     * status code. Groq's per-minute token bucket refills in ~15s — waiting is
     * exactly right and abandoning the provider throws away a working key. Its
     * daily budget resets in hours — waiting is pointless and moving to the
     * next provider is right. Only retry-after can tell them apart.
     */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'LLMError';
  }
}

/** Parse Retry-After (seconds, or an HTTP date) into ms. */
export function retryAfterMs(resp: Response): number | undefined {
  const raw = resp.headers.get('retry-after');
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(raw);
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : undefined;
}

/** A pause we are willing to sit through mid-run rather than switch provider. */
export const MAX_WAIT_MS = 75_000;

// No provider call may hang forever. gemini-flash-latest was observed accepting
// a request and never answering (2026-12-23), which left the user's fetch lock
// held until the process restarted.
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 60_000;

async function post(name: string, url: string, headers: Record<string, string>, body: unknown): Promise<Response> {
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
  } catch (e) {
    if ((e as Error).name === 'TimeoutError') {
      throw new LLMError(`${name} did not answer within ${LLM_TIMEOUT_MS / 1000}s`, 504);
    }
    throw e;
  }
  if (!resp.ok) throw new LLMError(`${name} ${resp.status}: ${await resp.text()}`, resp.status, retryAfterMs(resp));
  return resp;
}

// Models get retired. Groq removed llama-3.3-70b-versatile, every scoring call
// began answering 404, and the app quietly fell back to keyword matching. So the
// configured model is only the FIRST choice: when it is gone, hung or
// rate-limited (Groq's limits are per model), the next one is tried.
const FALLBACK_MODELS: Record<string, string[]> = {
  groq: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
  gemini: ['gemini-flash-latest', 'gemini-flash-lite-latest'],
  cerebras: ['gpt-oss-120b'],
  anthropic: ['claude-haiku-5-5'],
};

/** Models found missing or hung, skipped until the given time. */
const benched = new Map<string, number>();
const BENCH_MS = 60 * 60_000;

export function isMissingModel(e: unknown): boolean {
  return e instanceof LLMError && (e.status === 404 || e.status === 400) && MODEL_MESSAGE.test(e.message);
}

export async function withModels(
  provider: string,
  preferred: string,
  call: (model: string) => Promise<string>,
): Promise<string> {
  const all = [...new Set([preferred, ...(FALLBACK_MODELS[provider] ?? [])])];
  const usable = all.filter((m) => (benched.get(`${provider}:${m}`) ?? 0) < Date.now());
  const models = usable.length ? usable : all;
  let limited: LLMError | undefined;
  let last: unknown;

  for (const model of models) {
    // Counted per attempt, and BEFORE the call: a request that comes back 429
    // has still been spent as far as most providers' counters go.
    void usage.bump(provider);
    try {
      return await call(model);
    } catch (e) {
      last = e;
      if (isRateLimit(e)) {
        // Keep the shortest wait: that is when this provider is next usable.
        const err = e as LLMError;
        if (!limited || (err.retryAfterMs ?? Infinity) < (limited.retryAfterMs ?? Infinity)) limited = err;
      } else if (isMissingModel(e) || (e instanceof LLMError && (e.status === 503 || e.status === 504))) {
        benched.set(`${provider}:${model}`, Date.now() + BENCH_MS);
        console.error(`[llm] ${provider} model ${model} unavailable: ${(e as Error).message.slice(0, 120)}`);
      } else {
        throw e; // bad key, bad request: another model cannot help
      }
    }
  }
  throw limited ?? last;
}

export function isRateLimit(e: unknown): boolean {
  return e instanceof LLMError && e.status === 429;
}

// Errors where retrying — with a smaller batch or anything else — cannot help
// for the remainder of this run: the key is wrong (401/403), the account cannot
// pay for the model (402), or the quota is gone (429). Callers should stop
// calling THIS provider and move to the next one rather than fan out.
// Gemini answers an invalid key with HTTP 400 INVALID_ARGUMENT / API_KEY_INVALID
// rather than 401 (verified 2026-08-05). Status alone therefore misses it, the
// caller mistakes it for "batch too big", splits, and fans out to one doomed
// request per job. Match the message as well.
const AUTH_MESSAGE =
  /api[ _]?key not valid|api_key_invalid|invalid api[ _]?key|unauthorized|permission denied|payment required|billing/i;

// A missing or inaccessible MODEL is terminal for that provider too. Cerebras
// answers a bad model name with 404 "Model does not exist or you do not have
// access to it" (observed 2026-08-05), and 404 is not otherwise terminal — so
// the caller kept retrying page by page, ten doomed requests for four pages.
const MODEL_MESSAGE = /model does not exist|model_not_found|no such model|unknown model|does not exist or you do not have access|decommissioned/i;

export function isTerminalForRun(e: unknown): boolean {
  if (!(e instanceof LLMError)) return false;
  if (e.status === 401 || e.status === 402 || e.status === 403 || e.status === 429) return true;
  if (e.status === 400 && AUTH_MESSAGE.test(e.message)) return true;
  return e.status === 504 || isMissingModel(e);
}

// Why a provider was retired, for the run log.
export function terminalReason(e: unknown): string {
  if (!(e instanceof LLMError)) return 'failed';
  if (e.status === 429) return 'rate limited';
  if (e.status === 402) return 'payment required';
  if (e.status === 504) return 'timed out';
  if (isMissingModel(e)) return 'model retired';
  return 'key rejected';
}

// Preference order is set by measured free-tier capacity, because this workload
// (extracting career pages + scoring a few hundred jobs daily) is large enough
// that the free ceiling is the binding constraint. Measured 2026-08-04:
//
//   nemotron    NVIDIA free tier — generous, OpenAI-compatible, reasoning support
//   groq        ~100,000 tokens/day, 1,000 req/day   <- most usable free tier
//   gemini            ~20 requests/day on 3.6-flash  (exhausts almost at once)
//   cerebras    key authenticates, but every model in the catalog returns
//               402 Payment Required — there is no usable free tier, so it
//               ranks last despite the headline quota. Kept because it is
//               excellent once billing is on, and BYOK users may have paid.
//   anthropic   paid only
//
// Cerebras caps context near 8k tokens, so batch sizes are smaller for it —
// see PAGES_PER_REQUEST and BATCH_SIZE.
const PREFERENCE: Exclude<LLMProvider, 'heuristic'>[] = [
  'nemotron',
  'groq',
  'gemini',
  'cerebras',
  'anthropic',
];

export function keyFor(config: Config, provider: LLMProvider): string {
  if (provider === 'nemotron') return config.nemotronApiKey;
  if (provider === 'cerebras') return config.cerebrasApiKey;
  if (provider === 'groq') return config.groqApiKey;
  if (provider === 'gemini') return config.geminiApiKey;
  if (provider === 'anthropic') return config.anthropicApiKey;
  return '';
}

/**
 * Every provider this config can actually reach, best first.
 *
 * Free tiers die without warning — a quota resets to zero, a model moves behind
 * billing (Cerebras did exactly that). One dead provider must not sink a run
 * when working keys are sitting right there, so callers walk this list.
 */
export function llmProviderChain(config: Config): Exclude<LLMProvider, 'heuristic'>[] {
  return PREFERENCE.filter((p) => Boolean(keyFor(config, p)));
}

/** Narrows a config to exactly one provider, so no call can silently use another. */
export function configForProvider(base: Config, provider: LLMProvider): Config {
  return {
    ...base,
    nemotronApiKey: provider === 'nemotron' ? base.nemotronApiKey : '',
    cerebrasApiKey: provider === 'cerebras' ? base.cerebrasApiKey : '',
    groqApiKey: provider === 'groq' ? base.groqApiKey : '',
    geminiApiKey: provider === 'gemini' ? base.geminiApiKey : '',
    anthropicApiKey: provider === 'anthropic' ? base.anthropicApiKey : '',
  };
}

export function llmProvider(config: Config): LLMProvider {
  return llmProviderChain(config)[0] ?? 'heuristic';
}

export function hasLLM(config: Config): boolean {
  return llmProviderChain(config).length > 0;
}

// Send a single-user-message prompt to the configured LLM and return its text.
// Uses the highest-preference provider this config has a key for; callers that
// want failover walk llmProviderChain() and narrow with configForProvider().
export async function llmComplete(prompt: string, config: Config, maxTokens = 500): Promise<string> {
  const provider = llmProvider(config);
  if (provider === 'heuristic') throw new Error('No LLM configured');

  switch (provider) {
    case 'nemotron':
      void usage.bump(provider);
      return nemotronComplete(prompt, config, maxTokens);
    case 'groq':
      return withModels('groq', config.groqModel, (m) =>
        openAiComplete('Groq', 'https://api.groq.com/openai/v1/chat/completions', config.groqApiKey, m, prompt, maxTokens));
    case 'gemini':
      return withModels('gemini', config.geminiModel, (m) => geminiComplete(prompt, config, m, maxTokens));
    case 'cerebras':
      return withModels('cerebras', config.cerebrasModel, (m) =>
        openAiComplete('Cerebras', 'https://api.cerebras.ai/v1/chat/completions', config.cerebrasApiKey, m, prompt, maxTokens));
    case 'anthropic':
      return withModels('anthropic', config.anthropicModel, (m) => anthropicComplete(prompt, config, m, maxTokens));
  }
}

// Groq and Cerebras both speak the OpenAI chat format.
async function openAiComplete(
  name: string, url: string, key: string, model: string, prompt: string, maxTokens: number,
): Promise<string> {
  const reasons = /gpt-oss/.test(model);
  const resp = await post(name, url, { authorization: `Bearer ${key}` }, {
    model,
    temperature: 0.2,
    // Reasoning is billed from the same output budget, so a ceiling sized for
    // the answer alone comes back empty.
    max_tokens: reasons ? Math.max(maxTokens, 1500) : maxTokens,
    ...(reasons ? { reasoning_effort: 'low' } : {}),
    messages: [{ role: 'user', content: prompt }],
  });
  const data: any = await resp.json();
  return data.choices?.[0]?.message?.content ?? '';
}

async function geminiComplete(prompt: string, config: Config, model: string, maxTokens: number): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const resp = await post('Gemini', url, { 'x-goog-api-key': config.geminiApiKey }, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      // Thoughts share the output-token budget, so give generous headroom or
      // they starve the actual answer and it comes back empty.
      maxOutputTokens: Math.max(maxTokens, 2048),
    },
  });
  const data: any = await resp.json();
  // A response can hold several parts; join every part that carries text so we
  // never drop the answer.
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  return parts.map((p: any) => p?.text ?? '').join('');
}

async function anthropicComplete(prompt: string, config: Config, model: string, maxTokens: number): Promise<string> {
  const resp = await post(
    'Anthropic',
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': config.anthropicApiKey, 'anthropic-version': '2023-06-01' },
    { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] },
  );
  const data: any = await resp.json();
  return data.content?.[0]?.text ?? '';
}

// Nemotron on NVIDIA's OpenAI-compatible endpoint, streamed because thinking can
// run long. Only `content` is returned: prepending the reasoning put stray braces
// in front of the answer and broke the JSON parsing every caller does.
async function nemotronComplete(prompt: string, config: Config, maxTokens: number): Promise<string> {
  const resp = await post(
    'Nemotron',
    'https://integrate.api.nvidia.com/v1/chat/completions',
    { authorization: `Bearer ${config.nemotronApiKey}` },
    {
      model: config.nemotronModel,
      temperature: 1.0,
      top_p: 0.95,
      max_tokens: Math.min(Math.max(maxTokens, 4096), 16384),
      messages: [{ role: 'user', content: prompt }],
      chat_template_kwargs: { enable_thinking: true },
      stream: true,
    },
  );
  if (!resp.body) throw new Error('Nemotron: no response body');

  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  for await (const chunk of resp.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? ''; // an event can be split across chunks
    for (const line of lines) {
      const data = line.startsWith('data: ') ? line.slice(6).trim() : '';
      if (!data || data === '[DONE]') continue;
      try {
        content += JSON.parse(data).choices?.[0]?.delta?.content ?? '';
      } catch {
        // a malformed event costs one fragment, not the response
      }
    }
  }
  return content;
}
