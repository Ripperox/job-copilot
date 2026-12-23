import { Job, Profile } from '../types';
import { Config } from '../config';
import { fetchMockJobs } from './mock';
import { fetchAdzunaJobs } from './adzuna';
import { fetchGreenhouseJobs } from './greenhouse';
import { fetchLeverJobs } from './lever';
import { fetchAshbyJobs } from './ashby';
import { fetchJSearchJobs } from './jsearch';
import { fetchJoobleJobs } from './jooble';
import { fetchFantasticJobs } from './fantastic';
import { fetchScrapedJobs } from './scraped';
import { fetchBoardJobs } from './boards';
import { fetchWorkdayJobs } from './workday';
import { fetchOracleJobs } from './oracle';
import { fetchSmartRecruitersJobs } from './smartrecruiters';
import { fetchMyNextHireJobs } from './mynexthire';
import { openToIndia } from './ats-filter';
import * as health from '../health';
import * as usage from '../usage';

// Aggregates all configured job sources. Falls back to the mock set so the app
// is usable with zero API keys. New sources (Greenhouse, Lever, ...) plug in here.
// Aggregates all configured job sources. Falls back to the mock set so the app
// is usable with zero API keys. New sources plug into TASKS below.
//
// Sources run CONCURRENTLY. They were awaited one after another, so a run took
// the SUM of every provider's latency — and the slowest, career-page scraping,
// can be a minute on its own while the ATS boards answer in under a second.
// They are independent network calls, so the wall clock should be the slowest
// one, not the total.
//
// allSettled, not all: one provider being rate-limited or down must never fail
// the others. Each task already catches internally; this is the belt to that
// bracer, and it keeps the partial results either way.
// Paid-tier search APIs, about 200 requests a month free. A fetch runs on every
// boot and every hour, which spent a month's allowance in days (and JSearch bills
// for overage), so these are read at most twice a day.
const METERED = new Set(['jsearch', 'activejobs', 'linkedin']);
const METERED_INTERVAL_MS = Number(process.env.METERED_INTERVAL_HOURS ?? 12) * 3_600_000;

// Aggregators keep dead listings around; a role this old is rarely still open.
const AGGREGATORS = new Set(['adzuna', 'jsearch', 'jooble', 'activejobs', 'linkedin', 'remoteok', 'remotive', 'weworkremotely']);
const MAX_AGE_DAYS = 45;

export function isFresh(job: Job, now = Date.now()): boolean {
  if (!AGGREGATORS.has(job.source) || !job.postedAt) return true;
  const posted = Date.parse(job.postedAt);
  return Number.isNaN(posted) || now - posted <= MAX_AGE_DAYS * 86_400_000;
}

// One source that never answers must not hold the whole fetch open. Career pages
// are paced on purpose, so they get longer.
function withDeadline<T>(label: string, work: Promise<T>): Promise<T> {
  const ms = label === 'scraped' ? 180_000 : 60_000;
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000}s`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function gatherJobs(profile: Profile, config: Config): Promise<{ jobs: Job[]; sources: string[] }> {
  type Task = { label: string; run: () => Promise<Job[]> };
  const tasks: Task[] = [];

  if (config.adzunaAppId && config.adzunaAppKey) {
    tasks.push({ label: 'adzuna', run: () => fetchAdzunaJobs(profile, config) });
  }
  if (config.greenhouseBoards.length > 0) {
    tasks.push({ label: 'greenhouse', run: () => fetchGreenhouseJobs(config.greenhouseBoards) });
  }
  if (config.leverBoards.length > 0) {
    tasks.push({ label: 'lever', run: () => fetchLeverJobs(config.leverBoards) });
  }
  if (config.ashbyBoards.length > 0) {
    tasks.push({ label: 'ashby', run: () => fetchAshbyJobs(config.ashbyBoards) });
  }
  if (config.jsearchApiKey) {
    tasks.push({ label: 'jsearch', run: () => fetchJSearchJobs(profile, config) });
  }
  if (config.joobleApiKey) {
    tasks.push({ label: 'jooble', run: () => fetchJoobleJobs(profile, config) });
  }
  if (config.activeJobsApiKey) {
    tasks.push({
      label: 'activejobs',
      run: () => fetchFantasticJobs(
        { host: 'active-jobs-db.p.rapidapi.com', path: '/active-ats', label: 'activejobs', apiKey: config.activeJobsApiKey },
        profile, config,
      ),
    });
  }
  if (config.linkedinJobsApiKey) {
    tasks.push({
      label: 'linkedin',
      run: () => fetchFantasticJobs(
        { host: 'linkedin-job-search-api.p.rapidapi.com', path: '/active-jb', label: 'linkedin', apiKey: config.linkedinJobsApiKey },
        profile, config,
      ),
    });
  }
  // Free public remote boards — RemoteOK, Remotive, We Work Remotely. No keys,
  // no Firecrawl credits, ~340 jobs a run. Registered as one task that fans out
  // internally, then split back into per-board results so a board that goes
  // quiet is visible in the health panel rather than lost in a total.
  tasks.push({
    label: 'boards',
    run: async () => {
      // Remote boards are full of "USA Only" roles. Keep what is open to India, or
      // to somewhere this user said they would work.
      const places = profile.locations.map((l) => l.trim().toLowerCase()).filter((l) => l && l !== 'remote');
      const reachable = (j: Job) =>
        openToIndia(j.location) || places.some((p) => j.location.toLowerCase().includes(p));
      const results = (await fetchBoardJobs()).map((r) => ({ ...r, jobs: r.jobs.filter(reachable) }));
      for (const r of results) {
        void health.recordOk(r.source, 'job', r.jobs.length);
      }
      return results.flatMap((r) => r.jobs);
    },
  });

  // Enterprise ATS platforms. Large employers do not use Greenhouse/Lever/Ashby
  // — they run Workday, Oracle Recruiting Cloud, SuccessFactors or Phenom. The
  // first two answer with JSON and no key, so they are read directly here rather
  // than spent as Firecrawl credits; the other two only render HTML and stay in
  // the career-page queue.
  tasks.push({
    label: 'workday',
    run: async () => {
      const results = await fetchWorkdayJobs();
      for (const r of results) {
        const name = `workday:${r.company.toLowerCase()}`;
        if (r.error) void health.recordFailure(name, 'job', r.error);
        else void health.recordOk(name, 'job', r.jobs.length);
      }
      if (results.every((r) => r.error)) throw new Error(`every tenant failed: ${results[0]?.error}`);
      return results.flatMap((r) => r.jobs);
    },
  });
  tasks.push({
    label: 'oracle',
    run: async () => {
      const results = await fetchOracleJobs();
      for (const r of results) {
        void health.recordOk(`oracle:${r.company.toLowerCase().replace(/\s+/g, '')}`, 'job', r.jobs.length);
      }
      return results.flatMap((r) => r.jobs);
    },
  });

  tasks.push({
    label: 'smartrecruiters',
    run: async () => {
      const results = await fetchSmartRecruitersJobs();
      for (const r of results) {
        void health.recordOk(`smartrecruiters:${r.company.toLowerCase().replace(/\s+/g, '')}`, 'job', r.jobs.length);
      }
      return results.flatMap((r) => r.jobs);
    },
  });

  tasks.push({
    label: 'mynexthire',
    run: async () => {
      const results = await fetchMyNextHireJobs();
      for (const r of results) {
        void health.recordOk(`mynexthire:${r.company.toLowerCase()}`, 'job', r.jobs.length);
      }
      return results.flatMap((r) => r.jobs);
    },
  });

  // Company career pages. Unlike the aggregators above, these carry roles that
  // are earlier and far less competed — often before they syndicate anywhere.
  if (config.scrapeCareerPages.length > 0) {
    tasks.push({ label: 'scraped', run: () => fetchScrapedJobs(profile, config) });
  }

  const lastRead = new Map(
    (await health.all().catch(() => [])).map((h) => [h.name, Date.parse(h.checkedAt)]),
  );
  const due = tasks.filter(
    (t) => !METERED.has(t.label) || Date.now() - (lastRead.get(t.label) ?? 0) >= METERED_INTERVAL_MS,
  );

  const started = Date.now();
  // One call per source per run — counted whether it succeeds or not, because a
  // request that comes back 429 has still been spent against the plan.
  // JSearch and Adzuna make one request per role.
  const perRole = Math.min(3, Math.max(1, profile.roles.length));
  due.forEach((t) => void usage.bump(t.label, t.label === 'jsearch' || t.label === 'adzuna' ? perRole : 1));
  const settled = await Promise.allSettled(due.map((t) => withDeadline(t.label, t.run())));

  const jobs: Job[] = [];
  const sources: string[] = [];
  let gotReal = false;

  settled.forEach((outcome, i) => {
    const { label } = due[i];
    if (outcome.status === 'fulfilled') {
      const fresh = outcome.value.filter((j) => isFresh(j));
      jobs.push(...fresh);
      sources.push(`${label}(${fresh.length})`);
      gotReal = true;
      void health.recordOk(label, 'job', fresh.length);
    } else {
      const msg = String(outcome.reason?.message ?? outcome.reason).slice(0, 200);
      console.error(`${label} source failed:`, msg);
      // Surface it in the product, not just in stderr where nobody looks.
      void health.recordFailure(label, 'job', msg);
    }
  });
  console.log(`[sources] ${due.length} sources in parallel, ${jobs.length} jobs, ${Date.now() - started}ms`);

  // Sample jobs are for trying the app locally. In production an outage must not
  // plant invented postings in a real person's list.
  if (!config.isProduction && (!gotReal || jobs.length === 0)) {
    const m = fetchMockJobs();
    jobs.push(...m);
    sources.push(`mock(${m.length})`);
  }

  return { jobs, sources };
}
