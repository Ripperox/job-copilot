import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import app from '../src/server';
import { db } from '../src/db';
import { closePool, pool } from '../src/db/pool';
import { resetDb, TEST_USER_ID } from './helpers/db';
import { isFresh } from '../src/sources';
import { llmConfigForUser } from '../src/user-llm';
import { signSession, SESSION_COOKIE } from '../src/auth/session';
import { encryptSecret } from '../src/crypto';
import { config } from '../src/config';
import { Job, Profile } from '../src/types';

const DAY = 86_400_000;
const job = (id: string, over: Partial<Job> = {}): Job => ({
  id, source: 'greenhouse', title: 'Backend Engineer', company: 'Acme', location: 'India',
  description: 'Node.js', url: 'u', salary: null, postedAt: null, createdAt: new Date().toISOString(), ...over,
});
const profile: Profile = {
  resumeText: 'Node.js', roles: ['Backend Engineer'], locations: ['India'],
  salaryFloor: { amount: null, currency: 'INR', period: 'year' }, maxYoE: 3, mustHaves: [], cvVariants: ['Backend'],
};
const seen = (id: string, days: number) =>
  pool.query(`UPDATE jobs SET last_seen_at = now() - $2 * INTERVAL '1 day' WHERE id = $1`, [id, days]);
const list = async () =>
  (await db.listScoredJobs(TEST_USER_ID, { minScore: 0, source: '', includeDismissed: false, limit: 50, offset: 0 }))
    .jobs.map((j) => j.id).sort();
const cookie = () => `${SESSION_COOKIE}=${signSession(TEST_USER_ID, config)}`;

beforeEach(resetDb);
afterEach(() => vi.unstubAllGlobals());
afterAll(closePool);

describe('closed postings', () => {
  it('hides a company-board job its board stopped listing', async () => {
    await db.upsertJobs([job('open'), job('closed')]);
    await seen('closed', 8);
    expect(await list()).toEqual(['open']);
    expect((await db.unscoredJobs(TEST_USER_ID)).map((j) => j.id)).toEqual(['open']);
    expect(await db.countJobs()).toBe(1);
  });

  it('gives aggregators longer, since they only return their newest page', async () => {
    await db.upsertJobs([job('new'), job('adz', { source: 'adzuna' }), job('old', { source: 'adzuna' })]);
    await seen('adz', 20);
    await seen('old', 31);
    expect(await list()).toEqual(['adz', 'new']);
  });

  it('never hides a job already in the pipeline', async () => {
    await db.upsertJobs([job('open'), job('applied')]);
    await seen('applied', 90);
    await db.setMeta(TEST_USER_ID, 'applied', { status: 'applied' });
    expect(await list()).toEqual(['applied', 'open']);
  });

  it('keeps a tracked job listed when its score is below the floor', async () => {
    await db.upsertJobs([job('low'), job('applied')]);
    await db.setMeta(TEST_USER_ID, 'applied', { status: 'applied' });
    const { jobs } = await db.listScoredJobs(TEST_USER_ID, { minScore: 80, source: '', includeDismissed: false, limit: 50, offset: 0 });
    expect(jobs.map((j) => j.id)).toEqual(['applied']);
  });

  it('keeps the list after the server has been asleep for months', async () => {
    await db.upsertJobs([job('a'), job('b')]);
    await seen('a', 90);
    await seen('b', 91);
    expect(await list()).toEqual(['a', 'b']);
  });

  it('brings a job back when it is seen again', async () => {
    await db.upsertJobs([job('open'), job('x')]);
    await seen('x', 20);
    await db.upsertJobs([job('x')]);
    expect(await list()).toEqual(['open', 'x']);
  });
});

it('saves a fetch in which a board lists the same job twice', async () => {
  expect(await db.upsertJobs([job('dup'), job('dup'), job('other')])).toBe(2);
});

it('drops old aggregator listings but trusts company boards', () => {
  const old = new Date(Date.now() - 60 * DAY).toISOString();
  expect(isFresh(job('a', { source: 'adzuna', postedAt: old }))).toBe(false);
  expect(isFresh(job('b', { source: 'ashby', postedAt: old }))).toBe(true);
  expect(isFresh(job('c', { source: 'adzuna', postedAt: null }))).toBe(true);
});

it("never lets a user's scoring reach the operator's Nemotron key", async () => {
  const { config: c } = await llmConfigForUser(TEST_USER_ID, { ...config, nemotronApiKey: 'nvapi-operator' });
  expect(c.nemotronApiKey).toBe('');
});

it('lets the client poll re-score progress without hitting the re-score limit', async () => {
  for (let i = 0; i < 8; i++) await request(app).get('/api/rescore').set('Cookie', cookie()).expect(200);
});

it('re-score upgrades keyword scores with the model, best matches first', async () => {
  await db.setProfile(TEST_USER_ID, profile);
  await db.upsertJobs([job('fit'), job('senior', { title: 'Senior Backend Engineer' })]);
  await db.setUserKey(TEST_USER_ID, encryptSecret('gsk_test', config.keyEncryptionSecret), 'gsk', 'groq');
  vi.stubGlobal('fetch', async () =>
    Response.json({ choices: [{ message: { content: '{"score":91,"reason":"Strong Node fit","cvVariant":"Backend"}' } }] }));

  const res = await request(app).post('/api/rescore').set('Cookie', cookie()).expect(202);
  expect(res.body.progress.total).toBe(1); // the senior role never costs a request
  await vi.waitFor(async () => {
    const s = await request(app).get('/api/rescore').set('Cookie', cookie());
    expect(s.body.running).toBe(false);
  }, 5000);

  expect((await db.getScore(TEST_USER_ID, 'fit'))?.score).toBe(91);
  expect((await db.getScore(TEST_USER_ID, 'senior'))?.score).toBe(5);
});
