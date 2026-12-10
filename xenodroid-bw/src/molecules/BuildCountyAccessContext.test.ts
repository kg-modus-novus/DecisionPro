import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RatioOfReportedDays, ParseCountyAttestation, countyKey } from './BuildCountyAccessContext.js';

test('only explicit Florida aliases and the county suffix fold into canonical keys', () => {
  assert.equal(countyKey('DADE', 'FL'), 'MIAMIDADE');
  assert.equal(countyKey('Miami-Dade County', 'FL'), 'MIAMIDADE');
  assert.equal(countyKey('Lee County', 'FL'), 'LEE');
  assert.equal(countyKey('Bay County', 'FL'), 'BAY');
  assert.equal(countyKey('HILLSBOURGH', 'FL'), 'HILLSBOROUGH');
  assert.equal(countyKey('Jacksonville', 'FL'), 'JACKSONVILLE');
  assert.equal(countyKey('DADE', 'KY'), 'DADE');
});

test('county Medicaid day share uses underlying full-cohort day totals', () => {
  assert.equal(RatioOfReportedDays(100, 1100), 100 / 1100);
  assert.equal(RatioOfReportedDays(null, 1100), null);
  assert.equal(RatioOfReportedDays(100, null), null);
  assert.equal(RatioOfReportedDays(100, 0), null);
});

test('depot export refuses county snapshots with missing or empty reconciliation evidence', () => {
  const error = /Rebuild and reconcile the county snapshot/;
  assert.throws(() => ParseCountyAttestation('187 county rows; notes from older loader'), error);
  assert.throws(() => ParseCountyAttestation(JSON.stringify({
    checks: [], sourceNotes: ['Kentucky', 'Florida', 'AHRF'],
  })), error);
  assert.throws(() => ParseCountyAttestation(JSON.stringify({
    checks: [{ check_id: 'COUNTY-AHRF-ROWS', ok: false }], sourceNotes: [],
  })), error);
});
