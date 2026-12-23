import { Job, Profile } from '../types';
import { Config } from '../config';

// Jooble aggregator API (free key on request at https://jooble.org/api/about).
// Strong India coverage. POST { keywords, location } to /api/{key}.
export async function fetchJoobleJobs(profile: Profile, config: Config): Promise<Job[]> {
  // One role, country-wide. Jooble returns zero for a city such as "Bangalore",
  // which read as a healthy source with nothing to offer.
  const keywords = profile.roles[0] || 'software engineer';
  const location = config.adzunaCountry === 'in' ? 'India' : profile.locations[0] || '';

  const resp = await fetch(`https://jooble.org/api/${config.joobleApiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keywords, location }),
  });
  if (!resp.ok) throw new Error(`Jooble ${resp.status}: ${await resp.text()}`);
  const data: any = await resp.json();
  const now = new Date().toISOString();

  return (data.jobs || []).map((r: any): Job => ({
    id: `jooble:${r.id ?? r.link}`,
    source: 'jooble',
    title: r.title || '',
    company: r.company || 'Unknown',
    location: r.location || '',
    description: String(r.snippet || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    url: r.link || '',
    salary: r.salary || null,
    postedAt: r.updated || null,
    createdAt: now,
  }));
}
