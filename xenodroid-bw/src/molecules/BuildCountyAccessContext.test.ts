import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MeasureMedicaidDayShare, ParseCountyAttestation, countyKey } from './BuildCountyAccessContext.js';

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
  const sample = {
    state_code: 'FL' as const, county_name: 'DADE', facilities: '1', review_count: '0', beds: '10',
    report_count: '1', valid_day_report_count: '1', medicaid_days: '10', total_days: '100',
  };
  const other = { ...sample, county_name: 'MIAMI-DADE', medicaid_days: '90', total_days: '1000' };
  assert.equal(MeasureMedicaidDayShare([sample, other]), 100 / 1100);
  assert.equal(MeasureMedicaidDayShare([sample, { ...other, report_count: '2' }]), null);
  assert.equal(MeasureMedicaidDayShare([sample, { ...other, valid_day_report_count: '0', medicaid_days: null }]), null);
  assert.equal(MeasureMedicaidDayShare([sample, { ...other, report_count: null, total_days: null }]), null);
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
