import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { EfficiencyReviewCandidateOwner } from './EfficiencyReviewCandidateOwner.js';
import { EFFICIENCY_METHOD_REFERENCES } from '../lib/efficiencyMethodReferences.js';
import type { EfficiencyMethodReferences } from '../lib/efficiencyMethodReferences.js';
import type { SourceEvidence } from '../lib/efficiencyCandidateInputs.js';
import { CENSUS_POPULATION_SOURCE_URIS } from '../lib/efficiencyPublisherCitations.js';

const evidence: SourceEvidence = {
  loadId: 'test-source', uri: 'https://example.gov/fixture', date: '2026-11-23', rowCount: 100,
  objects: [{ id: 'test-archive', hash: 'a'.repeat(64) }],
};
const fredPriceEvidence = {
  ...evidence, loadId: 'test-price-source', requestId: 'efficiency-load-prices',
  uri: 'https://fred.stlouisfed.org/graph/?id=CPIAUCNS,GDPDEF',
};
const censusPopulationEvidence = {
  ...evidence, loadId: 'test-population-source', requestId: 'efficiency-load-population',
  uri: CENSUS_POPULATION_SOURCE_URIS[1],
};
const states = 'AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' ');
type Case = Record<string, Record<string, unknown>[]>;

const allSuccessfulRequestIds = [
  'efficiency-spending-ky', 'efficiency-spending-fl', 'efficiency-spending-wv',
  'efficiency-contracts-ky', 'efficiency-contracts-fl', 'efficiency-contracts-wv',
  'efficiency-load-asfin', 'efficiency-load-aspep-fte', 'efficiency-load-population',
  'efficiency-load-prices', 'efficiency-load-needs', 'efficiency-load-fac-single-audits',
];

function arrange(input: Case, options: { breakWrite?: boolean; activeLock?: boolean;
  references?: EfficiencyMethodReferences; succeededRequests?: string[];
  priceEvidence?: SourceEvidence & { requestId: string }; useCensusPopulationEvidence?: boolean } = {}) {
  const persisted: { method: string; rows: Record<string, unknown>[]; claims: any[]; gaps: Record<string, unknown>[] }[] = [];
  const queries: string[] = [];
  const loadNotes: { coverage: Record<string,string>; coverageDetail: Record<string,string>; sourceLoadIds: string[] }[] = [];
  const attemptStatuses: string[] = [];
  const evidenceByKind: Record<string, SourceEvidence> = {};
  if (options.priceEvidence) evidenceByKind.prices = options.priceEvidence;
  if (options.useCensusPopulationEvidence) evidenceByKind.population = censusPopulationEvidence;
  const owner = new EfficiencyReviewCandidateOwner({
    query: async (sql: string, params: unknown[] = []) => {
      queries.push(sql);
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: !options.activeLock }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ released: true }] };
      if (sql.includes('INSERT INTO bw_ctl.load_history')) attemptStatuses.push(String(params[4]));
      if (sql.includes('WITH latest AS')) {
        return { rows: [{
          payload: Object.fromEntries(Object.entries(input).map(([key, rows]) =>
            [key, rows.map(row => ({ ...row, loadId: (evidenceByKind[key] ?? evidence).loadId }))])),
          evidence: Object.fromEntries([evidence, ...Object.values(evidenceByKind)].map(source => [source.loadId, source])),
          succeeded_requests: options.succeededRequests ?? allSuccessfulRequestIds,
        }] };
      }
      if (sql.includes('INSERT INTO bw_dso.dso_efficiency_candidate')) {
        const [method, rows, claims, gaps] = (params.slice(1, 5) as string[]);
        persisted.push({ method, rows: JSON.parse(rows), claims: JSON.parse(claims), gaps: JSON.parse(gaps) });
        return { rows: [{ candidates: JSON.parse(rows).length,
          claims: JSON.parse(claims).length, gaps: options.breakWrite ? 0 : JSON.parse(gaps).length }] };
      }
      if (sql.includes('SET completed_at')) {
        attemptStatuses.push(String(params[1]));
        if (params[1] === 'SUCCEEDED' && typeof params[5] === 'string') loadNotes.push(JSON.parse(params[5]));
      }
      return { rows: [], rowCount: 1 };
    },
  } as Pick<pg.PoolClient, 'query'>, options.references);
  return { owner, persisted, queries, loadNotes, attemptStatuses };
}

test('E01 holds out the target state and requires history, driver and price coverage', async () => {
  const years = [2022, 2023, 2024, 2025];
  const input = {
    functions: years.flatMap(year => states.map((state, index) => ({
      state, year, functionCode: 'FIN', measure: 'fte',
      amount: 70 + index * 2 + (state === 'KY' && year === 2025 ? 2_000 : 0),
    }))),
    population: years.flatMap(year => states.map((state, index) =>
      ({ state, year, population: 10_000 + index * 137 }))),
    needs: years.flatMap(year => states.flatMap((state, index) =>
      ['LAND', 'AGE', 'POVERTY'].map((driverCode, driver) =>
        ({ state, year, driverCode, value: (index + driver) % (4 + driver) + 2 })))),
    prices: years.flatMap(year => ['CPI', 'PCE'].map((indexCode, index) =>
      ({ indexCode, year, indexValue: 100 + (year - 2022) * (index + 1) }))),
  };
  const { owner, persisted } = arrange(input);
  await owner.DetectPeerBenchmarkCandidates();
  assert.deepEqual(persisted[0].rows.map(row => row.state_code), ['KY']);
  assert.equal(persisted[0].claims[0].claim.inputs.variants.length, 12);
  assert.equal(persisted[0].claims[0].claim.confidenceGrade, 2);
  assert.deepEqual(persisted[0].claims[0].claim.sourceHashes, [evidence.objects[0].hash]);
  const missing = arrange({ ...input, needs: [] });
  await missing.owner.DetectPeerBenchmarkCandidates();
  assert.equal(missing.persisted[0].rows.length, 0);
  assert.equal(missing.persisted[0].gaps.length, 3);

  const withheld = arrange(input, {
    priceEvidence: { ...fredPriceEvidence, uri: fredPriceEvidence.uri + '&unexpected=1' },
  });
  await withheld.owner.DetectPeerBenchmarkCandidates();
  assert.equal(withheld.persisted[0].rows.length, 0);
  assert.ok(withheld.persisted[0].gaps.some(gap => gap.gap_code === 'claim-provenance'));
  assert.equal(withheld.loadNotes[0].coverage.KY, 'partial');
  assert.match(withheld.loadNotes[0].coverageDetail.KY, /withheld results/);
  assert.deepEqual(withheld.loadNotes[0].sourceLoadIds, [fredPriceEvidence.loadId, evidence.loadId]);

  const noOutlier = arrange({
    ...input,
    functions: input.functions.map(row => row.state === 'KY' && row.year === 2025 ? { ...row, amount: 70 } : row),
  }, { priceEvidence: fredPriceEvidence });
  await noOutlier.owner.DetectPeerBenchmarkCandidates();
  assert.deepEqual(noOutlier.loadNotes[0].sourceLoadIds, [fredPriceEvidence.loadId, evidence.loadId]);
  assert.ok(!noOutlier.persisted[0].gaps.some(gap => gap.gap_code === 'claim-provenance'));
});

test('E15 displays the fixed primary base and checks earlier and later controls and two price indices', async () => {
  const years = [2010, 2013, 2015, 2016, 2017, 2019, 2020, 2025];
  const input = {
    functions: years.flatMap(year => states.map(state => ({
      state, year, functionCode: '01', measure: 'expenditure',
      amount: year === 2025 ? (state === 'KY' ? 200 : state === 'FL' ? 125 : 110) : 100,
    }))),
    population: years.flatMap(year => states.map(state =>
      ({ state, year, population: year === 2025 ? 105_000 : 100_000 }))),
    prices: years.flatMap(year => ['CPI', 'PCE'].map((indexCode, index) =>
      ({ indexCode, year, indexValue: year === 2025 ? 110 + index * 10 : 100 }))),
  };
  const { owner, persisted, loadNotes } = arrange(input, { priceEvidence: fredPriceEvidence, useCensusPopulationEvidence: true });
  await owner.DetectBaselineGrowthCandidates();
  assert.deepEqual(persisted[0].rows.map(row => row.state_code), ['KY']);
  const { claim } = persisted[0].claims[0];
  assert.ok(claim.sourceUris.includes('https://fred.stlouisfed.org/series/CPIAUCNS'));
  assert.ok(claim.sourceUris.includes('https://fred.stlouisfed.org/series/GDPDEF'));
  assert.ok(!claim.sourceUris.includes(fredPriceEvidence.uri));
  for (const uri of CENSUS_POPULATION_SOURCE_URIS) assert.ok(claim.sourceUris.includes(uri));
  assert.deepEqual(loadNotes[0].sourceLoadIds, [censusPopulationEvidence.loadId, fredPriceEvidence.loadId, evidence.loadId]);
  assert.equal(claim.methodVersion, '1.2.0');
  assert.deepEqual(claim.inputs.sensitivityBaseYears, [2010, 2015, 2016, 2017, 2020]);
  assert.equal(claim.inputs.primaryBaseYear, 2015);
  assert.equal(claim.inputs.comparisons.length, 20);
  assert.equal(claim.inputs.peerInputs.length, 50);
  assert.equal(claim.inputs.peerInputs[0].baseYears.length, 5);
  assert.ok(claim.range[1] > claim.range[0] && claim.range[0] > 0);
  assert.equal(claim.figure.growthPercent, 100);
  assert.equal(claim.figure.baseYear, 2015);
  assert.equal(claim.figure.baselineBufferPercent, 5);
  assert.ok(Math.abs(claim.figure.baselineLow - 15.5) < 0.0001);
  assert.ok(Math.abs(claim.figure.baselineHigh - 32.3) < 0.0001);
  assert.match(claim.limits[0], /2010, 2015, 2016, 2017, 2020/);

  const lateControlFails = arrange({
    ...input,
    functions: input.functions.map(row => row.state === 'KY' && row.year === 2020
      ? { ...row, amount: 199 } : row),
  });
  await lateControlFails.owner.DetectBaselineGrowthCandidates();
  assert.ok(!lateControlFails.persisted[0].rows.some(row => row.state_code === 'KY'));
  assert.ok(!lateControlFails.persisted[0].gaps.some(row => row.gap_code === 'growth-baseline-inputs'));

  const missingEarlyControl = arrange({
    ...input,
    prices: input.prices.filter(row => row.year >= 2015 || row.indexCode === 'CPI'),
  });
  await missingEarlyControl.owner.DetectBaselineGrowthCandidates();
  assert.equal(missingEarlyControl.persisted[0].rows.length, 0);
  assert.ok(missingEarlyControl.persisted[0].gaps.some(row => row.gap_code === 'growth-baseline-inputs'));
});

test('E15 omits a Census classification break, broad totals and nested current operations', async () => {
  const years = [2010, 2013, 2015, 2016, 2017, 2019, 2020, 2025];
  const { owner, persisted } = arrange({
    functions: ['SF0192', 'SF0193', 'SF0216', 'SF0217', 'SF0358', 'SF0176', 'SF0177'].flatMap(functionCode =>
      years.flatMap(year => states.map(state => ({
        state, year, functionCode, measure: 'expenditure', amount: year === 2025 && state === (['SF0216', 'SF0217'].includes(functionCode) ? 'FL' : 'KY') ? 200 : 100,
      })))),
    population: years.flatMap(year => states.map(state =>
      ({ state, year, population: year === 2025 ? 105_000 : 100_000 }))),
    prices: years.flatMap(year => ['CPI', 'PCE'].map((indexCode, index) =>
      ({ indexCode, year, indexValue: year === 2025 ? 110 + index * 10 : 100 + (year - 2015) * 5 }))),
  });
  await owner.DetectBaselineGrowthCandidates();
  assert.deepEqual(persisted[0].rows.map(row => [row.state_code, row.subject_key]), [
    ['FL', 'SF0216/expenditure'], ['KY', 'SF0192/expenditure'],
  ]);
  const { claim } = persisted[0].claims.find(row => row.state_code === 'KY');
  const displayedBaselineValues = claim.inputs.comparisons
    .filter(({ variant }: any) => variant.baseYear === claim.figure.baseYear)
    .map(({ variant }: any) => variant.result.baselinePercent);
  assert.equal(claim.figure.baselineLow, Math.min(...displayedBaselineValues));
  assert.equal(claim.figure.baselineHigh, Math.max(...displayedBaselineValues));
});

test('E14 uses exact adjacent-year prior references and reports grade 1', async () => {
  const peers = states.filter(state => state !== 'KY').slice(0, 11);
  const input = {
    audits: [
      { state: 'KY', year: 2023, aln: '93.778', ein: '100000002', ref: '2023-002', repeated: false, priorRef: '' },
      { state: 'KY', year: 2024, aln: '93.778', ein: '100000002', ref: '2024-002', repeated: true, priorRef: '2023-002',
        reportId: '2024-06-GSAFAC-0000000001' },
      { state: 'KY', year: 2025, aln: '93.778', ein: '100000002', ref: '2025-002', repeated: true, priorRef: '2024-002',
        reportId: '2025-06-GSAFAC-0000000001' },
      { state: 'KY', year: 2025, aln: '93.778', ein: '100000002', ref: '2025-003', repeated: true, priorRef: '2023-001' },
      ...[2024, 2025].flatMap(year => peers.map(state =>
        ({ state, year, aln: '93.778', ein: '100000003', ref: `${year}-001`, repeated: false, priorRef: '' }))),
    ],
  };
  const { owner, persisted } = arrange(input);
  await owner.DetectRepeatAuditFindingCandidates();
  assert.equal(persisted[0].rows.length, 1);
  const { claim } = persisted[0].claims[0];
  assert.deepEqual(claim.figure, { aln: '93.778', clusterName: 'Medicaid Cluster', year: 2025, consecutiveYears: 3 });
  assert.equal(claim.confidenceGrade, 1);
  assert.deepEqual(claim.identifiers, ['2025-06-GSAFAC-0000000001/2025-002', '2024-06-GSAFAC-0000000001/2024-002', '2023-002']);
  assert.equal(claim.sourceUris[0], 'https://app.fac.gov/dissemination/summary/2025-06-GSAFAC-0000000001');
});

test('E05 requires sustained boundary pattern, placebo and a publishable week', async () => {
  const spending = Array.from({ length: 12 }, (_, agency) =>
    Array.from({ length: 5 }, (_, index) => 2021 + index).flatMap(fiscalYear =>
      Array.from({ length: 12 }, (_, index) => ({
        state: 'KY', agencyCode: `A${agency}`, objectClass: '620', fiscalYear, fiscalMonth: index + 1,
        amount: agency === 0 && fiscalYear >= 2023 && index === 11 ? 900 : 100,
        paymentCount: 24, lastWeekAmount: index === 11 ? 25 : null, lastWeekCount: index === 11 ? 12 : null,
      })))).flat();
  const { owner, persisted } = arrange({ spending });
  await owner.DetectYearEndSpendingCandidates();
  assert.equal(persisted[0].rows.length, 1);
  assert.equal(persisted[0].claims[0].claim.figure.lastMonthPercent, 45);
  assert.equal(persisted[0].claims[0].claim.inputs.comparisons.length, 5);
  assert.match(persisted[0].claims[0].claim.sourceUris[0], /open|kentucky/i);
  const restricted = arrange({ spending: spending.map(row => ({
    ...row, lastWeekCount: row.agencyCode === 'A0' && row.fiscalYear === 2025 ? 10 : row.lastWeekCount,
  })) });
  await restricted.owner.DetectYearEndSpendingCandidates();
  assert.equal(restricted.persisted[0].rows.length, 0);
});

test('E06 groups Kentucky terms by fiscal year and withholds small complements', async () => {
  const contracts = Array.from({ length: 22 }, (_, index) => ({
    state: 'KY', agencyCode: 'A1', contractId: `C${index}`, version: '3',
    amendmentNumber: index < 11 ? 3 : 0, renewalNumber: 0,
    procurementMethod: index < 11 ? 'noncompetitive' : 'competitive',
    authority: index < 11 ? 'STATUTE-1' : '',
    startDate: index < 11 ? '2024-09-01' : '2025-01-01', endDate: '2025-06-30',
  }));
  const { owner, persisted } = arrange({ contracts });
  await owner.DetectContractRenewalCandidates();
  assert.equal(persisted[0].rows.length, 1);
  assert.deepEqual(persisted[0].claims[0].claim.figure, {
    agencyCode: 'A1', fiscalYear: 2025, contractCount: 22, amendedCount: 11, otherAuthorityCount: 11,
  });
  const restricted = arrange({ contracts: contracts.slice(0, 21) });
  await restricted.owner.DetectContractRenewalCandidates();
  assert.equal(restricted.persisted[0].rows.length, 0);
  assert.equal(restricted.owner.SuppressedCount, 1);
});

test('E07 requires a cited threshold and both placebo controls', async () => {
  const bands = Array.from({ length: 56 }, (_, index) => ({
    state: 'KY', agencyCode: 'A1', fiscalYear: 2025, lower: 72 + index, upper: 73 + index,
    paymentCount: index === 27 ? 180 : index === 28 ? 40 : 100, grain: 'purchase-order',
  }));
  const { owner, persisted } = arrange({ bands });
  await owner.DetectThresholdBunchingCandidates();
  assert.equal(persisted[0].rows.length, 0);
  assert.equal(persisted[0].gaps.length, 3);
  assert.ok(persisted[0].gaps.every(gap => String(gap.reason).includes('published procurement threshold')));
  const references: EfficiencyMethodReferences = { ...EFFICIENCY_METHOD_REFERENCES,
    thresholdAuthorities: [{ id: 'test-rule', state: 'KY', citation: 'RULE-1', uri: evidence.uri,
      threshold: 100, version: 'fixture', scope: 'test purchase orders' }],
    confirmedThresholdApplicability: [{ authorityId: 'test-rule', state: 'KY', agencyCode: 'A1', fiscalYear: 2025,
      window: 2, bandWidth: 1, grain: 'purchase-order', evidence }],
  };
  const confirmed = arrange({ bands }, { references });
  await confirmed.owner.DetectThresholdBunchingCandidates();
  assert.equal(confirmed.persisted[0].rows.length, 1);
  assert.equal(confirmed.persisted[0].claims[0].claim.inputs.controls.length, 3);
  assert.deepEqual(confirmed.loadNotes[0].coverage, { KY: 'run', WV: 'not-run', FL: 'not-run' });
  const unrelatedAuthority = arrange({ bands }, { references: {
    ...references, thresholdAuthorities: references.thresholdAuthorities.map(authority => ({ ...authority, state: 'FL' })),
  } });
  await unrelatedAuthority.owner.DetectThresholdBunchingCandidates();
  assert.equal(unrelatedAuthority.persisted[0].rows.length, 0);
  const postings = arrange({ bands: bands.map(row => ({ ...row, grain: 'payment-posting' })) }, { references });
  await postings.owner.DetectThresholdBunchingCandidates();
  assert.equal(postings.persisted[0].rows.length, 0);
});

test('E06 retains a safe WV directory count and withholds the small expiration group', async () => {
  const contracts = Array.from({ length: 78 }, (_, index) => ({
    state: 'WV', agencyCode: 'STATEWIDE', contractId: `C${index}`, version: 'directory',
    amendmentNumber: index < 18 ? 3 : 0, renewalNumber: 'WITHHELD',
    procurementMethod: '', authority: '', startDate: '',
    endDate: index < 5 ? '2026-12-30' : '2027-12-30',
  }));
  const { owner, persisted } = arrange({ contracts });
  await owner.DetectContractRenewalCandidates();
  assert.equal(persisted[0].rows.length, 1);
  assert.deepEqual(persisted[0].claims[0].claim.figure, { contractCount: 78, amendedCount: 18 });
  assert.equal(owner.SuppressedCount, 1);
  assert.ok(persisted[0].gaps.some(gap => gap.gap_code === 'contract-directory-history'));
});

test('a method publishes only its own slice and rolls back a candidate/ledger count mismatch', async () => {
  const { owner, persisted, queries, attemptStatuses } = arrange({}, { breakWrite: true });
  await assert.rejects(owner.DetectBaselineGrowthCandidates(), /did not reconcile/);
  assert.deepEqual(persisted.map(attempt => attempt.method), ['E15']);
  assert.deepEqual(attemptStatuses, ['RUNNING', 'FAILED']);
  const openAttempt = queries.findIndex(sql => sql.includes('INSERT INTO bw_ctl.load_history'));
  assert.ok(openAttempt > 0 && openAttempt < queries.findIndex(sql => sql.includes('WITH latest AS')));
  assert.equal(queries.at(-3), 'ROLLBACK');
  assert.match(queries.at(-2)!, /UPDATE bw_ctl.load_history/);
  assert.match(queries.at(-1)!, /advisory_unlock/);
  assert.ok(!queries.includes('COMMIT'));
});

test('source coverage and representative locks preserve method-slice authority', async () => {
  const completed = arrange({}, { succeededRequests: allSuccessfulRequestIds.filter(id => id !== 'efficiency-spending-ky') });
  await completed.owner.DetectBaselineGrowthCandidates();
  assert.match(completed.queries.find(sql => sql.includes('WITH latest AS'))!,
    /WHERE status = 'SUCCEEDED' AND load_class = 'REAL'\s+ORDER BY data_request_id, completed_at DESC NULLS LAST/);
  assert.ok(!completed.persisted[0].gaps.some(gap => gap.gap_code === 'efficiency-spending-ky'));
  await completed.owner.DetectYearEndSpendingCandidates();
  assert.ok(completed.persisted[1].gaps.some(gap => gap.gap_code === 'efficiency-spending-ky'));
  const blocked = arrange({}, { activeLock: true });
  await assert.rejects(blocked.owner.DetectBaselineGrowthCandidates(), /already holds the Efficiency slice/);
  assert.equal(blocked.queries.length, 1);
  assert.match(blocked.queries[0], /pg_try_advisory_lock/);
});
