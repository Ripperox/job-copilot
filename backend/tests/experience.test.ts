import { describe, it, expect } from 'vitest';
import { checkSeniority } from '../src/experience';
import { Job } from '../src/types';

const tooSenior = (description: string, title = 'Backend Engineer') =>
  checkSeniority({ title, description } as Job, 3).tooSenior;

describe('years of experience', () => {
  it('reads the floor of a range, however the range is written', () => {
    // Regression: only a plain hyphen counted, so "3–6 years" read as 6.
    for (const range of ['3-6 years', '3 - 6 years', '3–6 years', '3 — 6 yrs', '3 to 6 years', '2+ to 5 years']) {
      expect(tooSenior(`Experience: ${range}`), range).toBe(false);
    }
  });

  it('still rejects roles that really ask for more', () => {
    for (const ask of ['5+ years of experience', 'Minimum 5 year(s) of experience', '5–8+ years in Linux', '4 to 7 years', 'at least 6 yrs']) {
      expect(tooSenior(ask), ask).toBe(true);
    }
  });

  it('reads the title too', () => {
    expect(tooSenior('Great team.', 'Software Engineer (5-8 years)')).toBe(true);
  });

  it('does not mistake company history for a requirement', () => {
    for (const about of [
      'For over 20 years, Smartsheet has empowered teams.',
      'We have a 25+ year track record of innovation.',
      'Over the past 10 years we have grown.',
      'Founded 12 years ago in Pune.',
    ]) expect(tooSenior(about), about).toBe(false);
    expect(tooSenior('For over 20 years we have grown. You have 6+ years of experience.')).toBe(true);
  });
});
