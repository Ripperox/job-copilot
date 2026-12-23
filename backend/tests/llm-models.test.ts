import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { llmComplete, withModels, LLMError } from '../src/llm';
import { scoreJobsBatched } from '../src/batch-scoring';
import { closePool } from '../src/db/pool';
import { config } from '../src/config';
import { Job, Profile } from '../src/types';

// No network: fetch is stubbed throughout.
afterEach(() => vi.unstubAllGlobals());
afterAll(closePool);

const only = {
  ...config, nemotronApiKey: '', cerebrasApiKey: '', geminiApiKey: '', anthropicApiKey: '', groqApiKey: 'gsk_x',
};
const reply = (content: string) => Response.json({ choices: [{ message: { content } }] });

describe('model fallback', () => {
  it('uses another model when the configured one has been retired', async () => {
    // Regression: Groq removed llama-3.3-70b-versatile and all scoring silently
    // became keyword matching.
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { model } = JSON.parse(String(init.body));
      asked.push(model);
      return model === 'retired-model'
        ? new Response('{"error":{"message":"The model `retired-model` does not exist or you do not have access to it.","code":"model_not_found"}}', { status: 404 })
        : reply('OK');
    });
    expect(await llmComplete('hi', { ...only, groqModel: 'retired-model' })).toBe('OK');
    expect(asked).toEqual(['retired-model', 'openai/gpt-oss-120b']);
  });

  it('moves on from a model that hangs', async () => {
    const r = await withModels('test-hang', 'a', async () => { throw new LLMError('timed out', 504); }).catch((e) => e);
    expect(r.status).toBe(504);
  });

  it('does not try other models when the key itself is bad', async () => {
    let calls = 0;
    await expect(
      withModels('groq', 'some-model', async () => { calls++; throw new LLMError('bad key', 401); }),
    ).rejects.toThrow('bad key');
    expect(calls).toBe(1);
  });

  it('reports the shortest wait when every model is rate-limited', async () => {
    const waits = [9000, 2000, 5000];
    const e = await withModels('groq', 'm', async () => { throw new LLMError('slow', 429, waits.shift()); }).catch((x) => x);
    expect(e.retryAfterMs).toBe(2000);
  });
});

describe('batch scoring under a per-minute limit', () => {
  it('waits and carries on instead of falling back to keywords', async () => {
    const profile: Profile = {
      resumeText: 'Node', roles: ['Backend Engineer'], locations: ['Remote'],
      salaryFloor: { amount: null, currency: 'INR', period: 'year' }, maxYoE: 3, mustHaves: [], cvVariants: ['Backend'],
    };
    const jobs: Job[] = ['a', 'b'].map((id) => ({
      id, source: 't', title: 'Backend Engineer', company: 'c', location: 'Remote', description: 'Node',
      url: 'u', salary: null, postedAt: null, createdAt: '2026-08-02T00:00:00.000Z',
    }));
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      // Both models limited on the first attempt.
      if (++calls <= 2) return new Response('rate limit', { status: 429, headers: { 'retry-after': '0' } });
      return reply(JSON.stringify(jobs.map((j) => ({ id: j.id, score: 88, reason: 'fits', cvVariant: 'Backend' }))));
    });
    const out = await scoreJobsBatched(jobs, profile, { ...only, groqModel: 'openai/gpt-oss-120b' });
    expect(out.batched).toBe(2);
    expect(out.heuristic).toBe(0);
  });
});
