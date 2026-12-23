import { Job } from './types';

// Seniority / years-of-experience detection. Job data rarely has a clean "years
// required" field, so we infer it from the title and description. Used to
// down-rank roles that need more experience than the candidate targets.

const SENIOR_TITLE =
  /\b(senior|sr\.?|lead|principal|staff|architect|manager|director|head\s+of|vp|vice\s+president|expert)\b/i;

const JUNIOR_TITLE =
  /\b(junior|jr\.?|associate|entry[-\s]?level|graduate|grad|intern|internship|trainee|fresher)\b/i;

// Lowest "years required" mentioned in the text (the floor of a range), or null.
// Matches "5+ years", "5-7 years", "3–6 years", "3 to 4 years", "minimum 5 years".
const YEARS = /(\d{1,2})\s*\+?\s*(?:(?:[-\u2010-\u2015]|to)\s*\d{1,2}\s*\+?\s*)?(?:years?|yrs?)\b/gi;

// "For over 20 years, we have…" and "a 25+ year track record" describe the
// company, not the candidate.
const HISTORY_BEFORE = /\b(?:for\s+(?:over|more than|nearly|almost)|(?:past|last|next))\s*$/i;
const HISTORY_AFTER = /^\s*(?:ago|old|track record|history|legacy|in business|of (?:innovation|history|excellence|growth))\b/i;

function minYearsRequired(text: string): number | null {
  let min: number | null = null;
  for (const m of text.matchAll(YEARS)) {
    if (HISTORY_BEFORE.test(text.slice(Math.max(0, m.index - 30), m.index))) continue;
    if (HISTORY_AFTER.test(text.slice(m.index + m[0].length, m.index + m[0].length + 30))) continue;
    const n = Number(m[1]);
    if (n <= 25) min = min === null ? n : Math.min(min, n);
  }
  return min;
}

export interface SeniorityCheck {
  tooSenior: boolean;
  note: string; // short human-readable reason, empty if fine
}

export function checkSeniority(job: Job, maxYoE: number | null): SeniorityCheck {
  const title = job.title || '';
  const desc = job.description || '';

  // An explicit junior signal in the title always wins.
  if (JUNIOR_TITLE.test(title)) return { tooSenior: false, note: '' };

  const cap = maxYoE ?? 3;

  if (SENIOR_TITLE.test(title)) {
    return { tooSenior: true, note: 'senior-level title' };
  }

  const years = minYearsRequired(title) ?? minYearsRequired(desc);
  if (years !== null && years > cap) {
    return { tooSenior: true, note: `needs ~${years}+ yrs (above your ${cap})` };
  }

  return { tooSenior: false, note: '' };
}
