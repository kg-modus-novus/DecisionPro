import { describe, expect, it } from 'vitest';
import { COUNTY_ACCESS_CONTEXT } from '../data/alp/countyAccessContext.js';

describe('published county access evidence', () => {
  it('retains publisher provenance and all controls for both states when allowing claims', () => {
    const { reconciliation, sourceNotes } = COUNTY_ACCESS_CONTEXT;
    if (!reconciliation.claimAllowed) return;
    expect(sourceNotes.join(' ')).toMatch(/Kentucky/);
    expect(sourceNotes.join(' ')).toMatch(/Florida/);
    expect(sourceNotes.join(' ')).toMatch(/AHRF/);
    const passed = reconciliation.checks.filter(check => check.ok).map(check => check.check_id);
    expect(passed).toEqual(expect.arrayContaining([
      'COUNTY-KY-PDF-COUNTIES', 'COUNTY-KY-PDF-SUM', 'COUNTY-FL-PDF-COUNTIES',
      'COUNTY-FL-PDF-SUM', 'COUNTY-AHRF-ROWS',
    ]));
  });
});
