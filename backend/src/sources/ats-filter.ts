import { Job } from '../types';

// Shared location gate for the public ATS boards (Greenhouse / Lever / Ashby).
//
// Why this exists: these boards are free and unmetered, which makes them the
// right answer now that the paid aggregators are monthly-quota dead. But they
// are also huge — GitLab alone lists 185 roles, OKX 334 — and almost all of it
// is US-only. Ingesting everything would bury the pool and, worse, burn the
// scoring budget: the LLM free tier is the binding constraint, so every
// irrelevant job admitted here costs a real job somewhere else.
//
// Filtering at the source is far cheaper than scoring and then discarding.

const INDIA =
  /\b(india|bengaluru|bangalore|mumbai|pune|hyderabad|gurgaon|gurugram|delhi|noida|chennai|kolkata|ahmedabad)\b/i;

const GLOBAL = /\b(worldwide|global(?:ly)?|anywhere|any location)\b/i;
const ASIA = /\b(apac|asia|asia[- ]pacific)\b/i;

// Words that say HOW you work, not where. Whatever is left of a remote location
// once these are gone is a place, and a named place is a restriction.
const NOT_A_PLACE =
  /\b(remote(?:ly)?|hybrid|fully|full|100|work(?:ing)?|from|home|wfh|first|friendly|only|flexible|eligible|distributed|position|role|or|and)\b/gi;

/**
 * True when a posting is plausibly open to someone based in India.
 *
 * India, worldwide and Asia-wide all qualify outright. Bare "Remote" qualifies
 * only when it names nowhere else. This used to be a list of countries to reject,
 * which let through every "Remote, San Francisco HQ" and "Remote - TX": there is
 * no finishing a list of the world's cities.
 */
export function openToIndia(location: string): boolean {
  const loc = (location || '').trim();
  if (!loc) return false;
  if (INDIA.test(loc) || GLOBAL.test(loc) || ASIA.test(loc)) return true;
  if (!/\bremote\b/i.test(loc)) return false;
  return !/\p{L}/u.test(loc.replace(NOT_A_PLACE, ' '));
}

/** Drops postings that nobody in India could take. */
export function filterOpenToIndia(jobs: Job[]): Job[] {
  return jobs.filter((j) => openToIndia(j.location));
}

/**
 * Board tokens are lowercase slugs ("phonepe", "job-copilot"). Greenhouse's
 * board API does not return a company name — the previous code used the first
 * department, which produced companies called "Engineering" — so derive a
 * readable name from the token instead.
 */
export function companyFromToken(token: string): string {
  return token
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// ---------------------------------------------------------------------------
// Engineering-title filter, for aggregator boards.
//
// The ATS boards in targets.ts are company-specific, so what comes back is
// broadly relevant. Aggregators are not: RemoteOK's feed returned "Beekeeper
// Academy of Achievement" and "General Staff Position", and Remotive answered
// `category=software-dev` with inside-sales roles. Storing those costs database
// rows and, worse, scoring budget — every junk row is a job the LLM might be
// asked to read.
//
// Deliberately generous. A false negative silently hides a real job, which is
// far more costly than a false positive that gets scored low and sinks. Titles
// are matched on word boundaries so "Go" does not match "Goalkeeper".
// ---------------------------------------------------------------------------

const ENGINEERING_TITLE =
  /\b(engineer|engineering|developer|programmer|software|sde|swe|backend|back[-\s]?end|frontend|front[-\s]?end|full[-\s]?stack|fullstack|devops|sre|platform|infrastructure|architect|data|ml|ai|machine\s?learning|qa|sdet|mobile|android|ios|web|cloud|security|api|database|dba)\b/i;

/** Titles that contain an engineering word but are not engineering jobs. */
const NOT_ENGINEERING =
  /\b(sales|recruiter|recruiting|account\s+executive|marketing|copywriter|customer\s+success|support\s+agent|teacher|tutor|nurse|driver|cleaner|janitorial|beekeeper|writer|editor|designer\s+of\s+content)\b/i;

export function isEngineeringTitle(title: string): boolean {
  const t = String(title ?? '');
  if (!t.trim()) return false;
  if (NOT_ENGINEERING.test(t)) return false;
  return ENGINEERING_TITLE.test(t);
}

export function filterEngineering<T extends { title: string }>(jobs: T[]): T[] {
  return jobs.filter((j) => isEngineeringTitle(j.title));
}
