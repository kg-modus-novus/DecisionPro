import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFederalSingleAuditYear } from './federalSingleAuditBulk.js';

const stateNames = [
  ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'],
  ['CA', 'California'], ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'],
  ['FL', 'Florida'], ['GA', 'Georgia'], ['HI', 'Hawaii'], ['KY', 'Kentucky'], ['WV', 'West Virginia'],
] as const;

const reports = Buffer.from([
  'report_id,auditee_ein,audit_year,auditee_name,auditee_state,entity_type,audit_type,is_public',
  ...stateNames.map(([code, name], index) =>
    `TEST-${code},${123456780 + index},2022,"State of ${name}",${code},state,single-audit,t`),
  'TEST-LOCAL,123456999,2022,"County of West Virginia",WV,local,single-audit,t',
].join('\r\n') + '\r\n');

function awardFile(count: number) {
  return Buffer.from(
    'report_id,award_reference,audit_year,federal_agency_prefix,federal_award_extension,findings_count\n' +
    `TEST-KY,AWARD-0001,2022,93,778,${count}\n` +
    'TEST-KY,AWARD-0002,2022,93,GSA_MIGRATION,1\n',
  );
}

const findings = Buffer.from([
  'report_id,award_reference,audit_year,reference_number,is_repeat_finding,prior_finding_ref_numbers,type_requirement',
  'TEST-KY,AWARD-0001,2022,2022-001,Y,"2021-001, 2019-002",L',
  'TEST-KY,AWARD-0001,2022,2022-001,N,,M',
  'TEST-KY,AWARD-0002,2022,2022-002,N,,P',
].join('\n') + '\n');

test('reconciles raw findings and withholds conflicting links and missing program identities', () => {
  const staged = parseFederalSingleAuditYear(2023, reports, awardFile(2), findings);
  assert.equal(staged.control.statewideReports, stateNames.length);
  assert.equal(staged.control.publishedFindingCount, 3);
  assert.equal(staged.control.parsedFindingCount, 3);
  assert.equal(staged.control.stagedFindingCount, 1);
  assert.equal(staged.control.unidentifiedProgramFindings, 1);
  assert.equal(staged.control.conflictingPublishedLinkKeys, 1);
  assert.equal(staged.control.repeatedSourceKeys, 1);
  assert.deepEqual(staged.findings.map(row => ({
    state: row.state_code, year: row.audit_year, aln: row.aln, report: row.report_id,
    repeated: row.repeat_flag, prior: row.prior_finding_ref, codes: row.requirement_code,
  })), [{
    state: 'KY', year: 2022, aln: '93.778', report: 'TEST-KY', repeated: null, prior: '', codes: 'LM',
  }]);
});

test('refuses an unreconciled award even when the other award matches', () => {
  assert.throws(
    () => parseFederalSingleAuditYear(2023, reports, awardFile(3), findings),
    /did not reconcile to the published award finding counts/,
  );
});
