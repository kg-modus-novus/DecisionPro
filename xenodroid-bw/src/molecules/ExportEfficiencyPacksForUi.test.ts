import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { REPO_ROOT } from '../config.js';
import { serializeEfficiencyPacks } from './ExportEfficiencyPacksForUi.js';

function sample() {
  return {
    candidates: [{
      state_code: 'KY',
      method_code: 'E14' as const,
      subject_key: 'KY|93.778',
      period: '2024',
      as_of_date: '2026-11-23',
      group_count: 11,
      load_history_id: 'run-1',
      figures: { aln: '93.778', year: 2024, consecutiveYears: 3, privateNotes: 'discarded' },
      claim: {
        formulaId: 'E14',
        methodVersion: '1',
        formula: 'Count consecutive years with a linked repeat result.',
        inputLoadIds: ['facet-1'],
        inputs: { auditYears: [2022, 2023, 2024] },
        figure: 3,
        confidenceGrade: 1,
        reviewer: 'Screen version 1',
        sourceUris: ['https://www.fac.gov/data/download/'],
        sourceObjectIds: ['object-1'],
        sourceHashes: ['a'.repeat(64)],
        identifiers: ['93.778'],
        valueBasis: 'Audit years',
        reconciliation: [{ loadId: 'private-run', asOfDate: '2026-11-23', result: 'Source load reconciled', sourceRowCount: 42 }],
        limits: [],
        privateNotes: 'discarded',
      },
    }],
    gaps: [{
      state_code: 'WV', method_code: 'E05' as const, gap_code: 'publication', reason: 'No paged source.',
      unblock_path: 'Request a supported data extract.',
    }],
    runs: [],
  };
}

test('projects the public ledger, series, source dates and gaps and suppresses small groups before serialization', () => {
  const read = sample();
  read.candidates.push({ ...read.candidates[0], subject_key: 'suppressed-identity', group_count: 10 });
  const result = serializeEfficiencyPacks(read);
  assert.equal(result.candidates.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /object-1|facet-1|run-1|sourceObjectIds|loadHistoryId/);
  assert.deepEqual(result.candidates[0].claim.reconciliation, [{ asOfDate: '2026-11-23', result: 'Source load reconciled', sourceRowCount: 42 }]);
  assert.equal(result.candidates[0].claim.asOfDate, '2026-11-23');
  assert.equal(result.gaps[0].unblockPath, 'Request a supported data extract.');
  assert.doesNotMatch(JSON.stringify(result), /discarded|suppressed-identity/);
});

test('refuses external prohibited strings in a nested claim, gap, or source URL', () => {
  const read = sample();
  read.candidates[0].claim.formula = 'DoGe';
  assert.throws(() => serializeEfficiencyPacks(read), /prohibited external text/);
  read.candidates[0].claim.formula = 'Count consecutive years.';
  read.gaps[0].unblock_path = 'DoGe';
  assert.throws(() => serializeEfficiencyPacks(read), /prohibited external text/);
  read.gaps[0].unblock_path = 'Request a supported data extract.';
  read.candidates[0].claim.sourceUris = ['https://www.fac.gov/data/doge/'];
  assert.throws(() => serializeEfficiencyPacks(read), /prohibited external text/);
});

test('rejects incomplete or credential-bearing claims without mentioning the sensitive source in the error', () => {
  const read = sample();
  read.candidates[0].claim.sourceUris = ['https://www.fac.gov/data/?access_token=example'];
  assert.throws(() => serializeEfficiencyPacks(read), { message: 'incomplete public claim ledger for E14' });
  read.candidates[0].claim.sourceUris = [];
  assert.throws(() => serializeEfficiencyPacks(read), /incomplete public claim ledger/);
});


test('all three presentation entry points can open a serialized source ledger', async () => {
  const modulePath = path.join(REPO_ROOT, 'wireframe V1/app/src/lib/efficiency/efficiencyPackProgram.js');
  const { EfficiencyPackPresentation } = await import(pathToFileURL(modulePath).href);
  for (const stateCode of ['KY', 'FL', 'WV']) {
    const read = sample();
    read.candidates[0].state_code = stateCode;
    Object.assign(read.candidates[0].figures, { clusterName: 'Medicaid Cluster' });
    const pack = new EfficiencyPackPresentation(stateCode, serializeEfficiencyPacks(read));
    pack.PresentEfficiencyPack();
    const section = pack.PackSections.find((row: {methodCode: string}) => row.methodCode === 'E14');
    assert.equal(section.candidates.length, 1);
    assert.equal(section.candidates[0].claim.reconciliation[0]['Source rows checked'], 42);
  }
});
