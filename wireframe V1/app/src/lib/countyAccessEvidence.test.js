import { describe, expect, it } from 'vitest';
import { COUNTY_ACCESS_CONTEXT } from '../data/alp/countyAccessContext.js';
import { FACILITY_FINANCIAL_DISTRESS } from '../data/alp/facilityFinancialDistress.js';

const states = { KY: ['21', 120], FL: ['12', 67] };
const floridaAliases = {
  DADE: 'MIAMIDADE',
  'MIAMI-DADE': 'MIAMIDADE',
  'LEE COUNTY': 'LEE',
  'BAY COUNTY': 'BAY',
  HILLSBOURGH: 'HILLSBOROUGH',
};
const unmatchedFloridaNames = new Set(['JACKSONVILLE', 'KERSHAW', 'OCALA', 'DUVALL', 'WORCESTER']);

function publishedCountyKey(state, label) {
  const name = label.trim().toUpperCase();
  return (state === 'FL' ? floridaAliases[name] : undefined) ?? name.replace(/ COUNTY$/, '').replace(/[^A-Z]/g, '');
}

function addPublished(entries, field) {
  const values = entries.map(entry => entry[field]).filter(value => value !== null);
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
}

describe('published county access evidence', () => {
  it('retains publisher provenance and all controls for both states', () => {
    const { reconciliation, sourceNotes } = COUNTY_ACCESS_CONTEXT;
    expect(reconciliation.status).toBe('PASS');
    expect(reconciliation.claimAllowed).toBe(true);
    expect(sourceNotes.join(' ')).toMatch(/Kentucky/);
    expect(sourceNotes.join(' ')).toMatch(/Florida/);
    expect(sourceNotes.join(' ')).toMatch(/AHRF/);
    expect(reconciliation.checks.every(check => check.ok)).toBe(true);
    expect(reconciliation.checks.map(check => check.check_id)).toEqual(expect.arrayContaining([
      'COUNTY-KY-PDF-COUNTIES', 'COUNTY-KY-PDF-SUM', 'COUNTY-FL-PDF-COUNTIES',
      'COUNTY-FL-PDF-SUM', 'COUNTY-AHRF-ROWS', 'COUNTY-SNF-COUNTY-TOTALS', 'COUNTY-HCRIS-COUNTY-TOTALS',
    ]));
  });

  it('exports exactly 187 canonical counties and reconciles each county to the facility rollup', () => {
    const fipsCodes = new Set();
    for (const [state, [fipsPrefix, expectedCount]] of Object.entries(states)) {
      const data = COUNTY_ACCESS_CONTEXT.byState[state];
      expect(data.countyCount).toBe(expectedCount);
      expect(data.countiesWithMembers).toBe(expectedCount);
      expect(data.countiesWithHpsa).toBe(expectedCount);

      const byCounty = new Map();
      const unmatched = new Set();
      const countyKeys = new Set(data.counties.map(county => county.countyKey));
      expect(countyKeys.size).toBe(expectedCount);
      for (const row of FACILITY_FINANCIAL_DISTRESS.byState[state].countyRollups.counties) {
        const key = publishedCountyKey(state, row.county);
        if (!countyKeys.has(key)) {
          unmatched.add(row.county);
          continue;
        }
        byCounty.set(key, [...(byCounty.get(key) ?? []), row]);
      }
      expect(unmatched).toEqual(state === 'FL' ? unmatchedFloridaNames : new Set());

      for (const county of data.counties) {
        expect(county.fips).toMatch(new RegExp(`^${fipsPrefix}\\d{3}$`));
        expect(fipsCodes.has(county.fips)).toBe(false);
        fipsCodes.add(county.fips);

        const reports = byCounty.get(county.countyKey) ?? [];
        expect(county.hcrisFacilityCount, county.county).toBe(addPublished(reports, 'facilityCount'));
        expect(county.hcrisNegativeMarginCount, county.county).toBe(addPublished(reports, 'lowMarginFacilityCount'));
        expect(county.hcrisTotalBeds, county.county).toBe(addPublished(reports, 'totalBeds'));
        if (county.hcrisAvgMedicaidDayShare !== null) {
          expect(county.hcrisAvgMedicaidDayShare).toBeGreaterThanOrEqual(0);
          expect(county.hcrisAvgMedicaidDayShare).toBeLessThanOrEqual(1);
        }
      }
    }
    expect(fipsCodes.size).toBe(187);
  });

  it('counts distinct current reports in Bradford and Taylor', () => {
    const { counties } = COUNTY_ACCESS_CONTEXT.byState.FL;
    expect(counties.find(county => county.countyKey === 'BRADFORD')).toMatchObject({
      hcrisFacilityCount: 2, hcrisNegativeMarginCount: 1, hcrisTotalBeds: 240,
    });
    expect(counties.find(county => county.countyKey === 'TAYLOR')).toMatchObject({
      hcrisFacilityCount: 2, hcrisNegativeMarginCount: 2, hcrisTotalBeds: 145,
    });
  });

  it('withholds incomplete weighted Medicaid-day shares for Florida alias groups', () => {
    const { counties } = COUNTY_ACCESS_CONTEXT.byState.FL;
    for (const [key, facilities, negative, beds] of [
      ['MIAMIDADE', 75, 25, 15036], ['LEE', 24, 13, 4232], ['HILLSBOROUGH', 40, 11, 8531], ['BAY', 8, 3, 729],
    ]) {
      expect(counties.find(county => county.countyKey === key)).toMatchObject({
        hcrisFacilityCount: facilities, hcrisNegativeMarginCount: negative, hcrisTotalBeds: beds, hcrisAvgMedicaidDayShare: null,
      });
    }
  });
});
