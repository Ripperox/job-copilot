import type { ScoredJob } from '../api'

// Locations arrive as free text ("Bengaluru, India", "Remote", "Amsterdam, NL").
// Each group lists spellings of the same place, so one choice catches them all.
const PLACES: string[][] = [
  ['netherlands', 'holland', 'nl'],
  ['united states', 'usa', 'us', 'u.s.'],
  ['united kingdom', 'england', 'uk', 'u.k.'],
  ['germany', 'de'],
  ['france', 'fr'],
  ['bengaluru', 'bangalore'],
  ['gurugram', 'gurgaon'],
  [
    'india', 'bengaluru', 'bangalore', 'mumbai', 'pune', 'hyderabad', 'gurugram',
    'gurgaon', 'delhi', 'noida', 'chennai', 'kolkata', 'ahmedabad',
  ],
]

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whole words only: as substrings, "in" matched Berlin and "de" matched Hyderabad. */
export function matchesLocation(location: string, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const group = PLACES.find((g) => g[0] === q) ?? PLACES.find((g) => g.includes(q))
  const forms = group ?? [q]
  const hay = (location || '').toLowerCase()
  return forms.some((f) => new RegExp(`(^|[^a-z])${escape(f)}($|[^a-z])`).test(hay))
}

export type SortBy = 'score' | 'newest'

export function postedTime(job: Pick<ScoredJob, 'postedAt' | 'createdAt'>): number {
  const t = Date.parse(job.postedAt ?? job.createdAt)
  return Number.isNaN(t) ? 0 : t
}

export function matchesText(job: Pick<ScoredJob, 'title' | 'company' | 'description'>, text: string): boolean {
  const hay = `${job.title} ${job.company} ${job.description}`.toLowerCase()
  return text.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w))
}
