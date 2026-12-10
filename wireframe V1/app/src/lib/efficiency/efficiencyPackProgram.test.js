import { describe, expect, it } from 'vitest';
import { EXTERNAL_PROHIBITED_TERMS, PROHIBITED_HEADLINE_TERMS } from '../../../../../shared/briefingTextGuards.mjs';
import { EFFICIENCY_PACKS } from '../../data/alp/efficiencyPacks.js';
import { efficiencyPackHref, isWestVirginiaPackLink, readWorkspaceLink } from '../workspaceLinks.js';
import { EfficiencyPackPresentation } from './efficiencyPackProgram.js';

const requiredStems = ['duplicat', 'excess', 'bloat', 'unnecessar', 'inefficien'];
const methodFigures = {
  E01: { functionCode: '23', measure: 'FTE', actual: 26.2, expectedLow: 18.5, expectedHigh: 20.6 },
  E15: { functionCode: '23', measure: 'expenditure', baseYear: 2015, year: 2025, growthPercent: 87, baselineLow: 19, baselineHigh: 31.2, baselineBufferPercent: 5 },
  E14: { aln: '93.778', clusterName: 'Medicaid Cluster', consecutiveYears: 3 },
  E05: { agencyCode: '10', objectClass: 'equipment', lastMonthPercent: 18, peerMedianPercent: 9 },
  E06: { agencyCode: '10', contractCount: 55, amendedCount: 15, otherAuthorityCount: 16, expiringCount: 11 },
  E07: { agencyCode: '10', windowLower: 4500, threshold: 5000, observedCount: 150, predictedCount: 119 },
};
const runs = Object.keys(methodFigures).map((methodCode) => ({ methodCode }));
const candidate = (methodCode, override = {}) => ({
  stateCode: 'KY',
  methodCode,
  subjectKey: `test-${methodCode}`,
  period: 'FY 2025',
  asOfDate: '2026-11-23',
  groupCount: 21,
  figures: methodFigures[methodCode],
  claim: { confidenceGrade: 2, sourceUris: ['https://www.census.gov/'], range: [] },
  ...override,
});

function present(stateCode, candidates = [], gaps = []) {
  const pack = new EfficiencyPackPresentation(stateCode, { ...EFFICIENCY_PACKS, candidates, gaps, runs });
  pack.PresentEfficiencyPack();
  return pack;
}

describe('Efficiency Analysis presentation', () => {
  it('renders facts and open questions from the six governed method templates', () => {
    for (const state of ['KY', 'FL', 'WV']) {
      const pack = present(state, Object.keys(methodFigures).map((method) => candidate(method, { stateCode: state })));
      expect(pack.PackSections).toHaveLength(6);
      expect(pack.HeadlineTermViolationCount).toBe(0);
      expect(pack.ExternalTermViolationCount).toBe(0);
      for (const section of pack.PackSections) {
        expect(section.candidates).toHaveLength(1);
        expect(section.candidates[0]).toMatchObject({
          headline: expect.stringMatching(/2025.* — .+\?$/),
          period: 'FY 2025',
          asOfDate: '2026-11-23',
          gradeLabel: 'Grade 2 · Measured with uncertainty',
          sources: [{ href: 'https://www.census.gov/', label: expect.stringContaining('www.census.gov') }],
        });
      }
      expect(pack.PackSections.find((s) => s.methodCode === 'E15').candidates[0].headline).toContain('2015 baseline, using population growth and prices with and without a 5% growth allowance, implies 19% to 31.2% growth');
    }
  });

  it('isolates state rows, suppresses groups under 11, and composes each source gap', () => {
    const rows = [candidate('E14', { groupCount: 10 }), candidate('E14', { stateCode: 'FL' }), candidate('E14', { groupCount: 11 })];
    const gaps = [{ stateCode: 'KY', methodCode: 'E06', gapCode: 'contract-source', reason: 'No control total was published.', unblockPath: 'Obtain a publisher control total.' }];
    const pack = present('KY', rows, gaps);
    expect(pack.SuppressedGroupCount).toBe(1);
    expect(pack.PackSections.find((s) => s.methodCode === 'E14').candidates).toHaveLength(1);
    expect(pack.PackSections.find((s) => s.methodCode === 'E06').gaps).toEqual(gaps);
  });

  it('uses a pending evidence gap for a method without a completed REAL run', () => {
    const pack = new EfficiencyPackPresentation('WV', { ...EFFICIENCY_PACKS, candidates: [], gaps: [], runs: [] });
    pack.PresentEfficiencyPack();
    expect(pack.PackSections).toHaveLength(6);
    expect(pack.PackSections.every((section) =>
      section.candidates.length === 0 && section.gaps[0].unblockPath.length > 0,
    )).toBe(true);
  });

  it('keeps the West Virginia change-order fact when the expiration subgroup is withheld', () => {
    const pack = present('WV', [candidate('E06', {
      stateCode: 'WV',
      period: '2026-11-19',
      figures: { amendedCount: 18 },
    })]);
    expect(pack.PackSections.find((s) => s.methodCode === 'E06').candidates[0].headline)
      .toBe('At least 18 statewide contracts in West Virginia carry three or more change orders as of 2026-11-19 — which are scheduled for re-bid?');
  });

  it('leads with a curated growth example and keeps other evidence accessible', () => {
    const rows = Object.keys(methodFigures).map((method) => candidate(method));
    rows.push(candidate('E01', { period: 'FY 2026' }), candidate('E14', { period: '2024' }));
    rows.push(candidate('E15', {
      subjectKey: 'reviewed-health',
      figures: { ...methodFigures.E15, functionCode: 'SF0264' },
    }));
    const pack = present('KY', rows);
    const featured = pack.FeaturedCandidates;
    const remaining = pack.PackSections.flatMap((section) => section.additionalCandidates);
    expect(featured).toHaveLength(5);
    expect(new Set(featured.map((row) => row.methodTitle)).size).toBe(5);
    expect(featured[0].period).toBe('FY 2026');
    expect(featured.find((row) => row.functionCode === 'SF0264').headline).toContain('Health');
    expect(remaining).toHaveLength(4);
    expect(new Set([...featured, ...remaining].map((row) => row.id)).size).toBe(rows.length);
  });

  it('uses Census function labels when they pass the headline guard', () => {
    const rows = ['EP0045', 'EP0725'].map((functionCode) => candidate('E01', {
      subjectKey: functionCode,
      figures: { ...methodFigures.E01, functionCode },
    }));
    const pack = present('KY', rows);
    expect(pack.FeaturedCandidates[0].headline).toContain('Financial Administration');
    const e01 = pack.PackSections.find((section) => section.methodCode === 'E01');
    expect(e01.additionalCandidates[0].headline).toContain('state function EP0725');
    expect(pack.HeadlineTermViolationCount).toBe(0);
  });

  it('shows the published-budget calibration only in the Florida pack', () => {
    const floridaBudgetComparison = {
      sourceUri: 'https://publisher.example/report.pdf', sourceName: 'Sample report',
      publisherComparison: 'Self-reported indexed baseline', reproducedComparison: 'Baseline recalculated',
      limits: ['Rounded inputs.'],
    };
    const exportWithComparison = { ...EFFICIENCY_PACKS, candidates: [], gaps: [], runs, floridaBudgetComparison };
    for (const stateCode of ['KY', 'FL', 'WV']) {
      const pack = new EfficiencyPackPresentation(stateCode, exportWithComparison);
      pack.PresentEfficiencyPack();
      if (stateCode === 'FL') {
        expect(pack.CalibrationSections[0]).toMatchObject({
          title: 'Florida budget baseline illustration', ...floridaBudgetComparison,
        });
      } else {
        expect(pack.CalibrationSections).toEqual([]);
      }
    }
  });

  it.each(requiredStems)('withholds headlines carrying the verdict stem %s in a filled value', (term) => {
    expect(PROHIBITED_HEADLINE_TERMS).toContain(term);
    const pack = present('KY', [candidate('E05', { figures: { ...methodFigures.E05, objectClass: `TEST-${term.toUpperCase()}` } })]);
    expect(pack.HeadlineTermViolationCount).toBe(1);
    expect(pack.PackSections.find((s) => s.methodCode === 'E05').candidates).toEqual([]);
  });

  it('withholds rows with prohibited external text anywhere in the claim or gap', () => {
    expect(EXTERNAL_PROHIBITED_TERMS).toContain('doge');
    const row = candidate('E14', { claim: { ...candidate('E14').claim, inputs: { items: [{ label: 'Example DoGe office' }] } } });
    const gap = { stateCode: 'KY', methodCode: 'E06', gapCode: 'guard', reason: 'DoGe', unblockPath: 'Follow up with the publisher.' };
    const pack = present('KY', [row], [gap]);
    expect(pack.ExternalTermViolationCount).toBe(2);
    expect(JSON.stringify(pack.PackSections)).not.toMatch(/doge/i);
    expect(JSON.stringify(EFFICIENCY_PACKS)).not.toMatch(/doge/i);
  });

  it('withholds verdict wording in limitations, gap reasons and unblock paths', () => {
    const claim = { ...candidate('E14').claim, limits: ['Confirms waste.'] };
    const gaps = [
      { stateCode: 'KY', methodCode: 'E06', gapCode: 'one', reason: 'This is fraud.', unblockPath: 'Find a control total.' },
      { stateCode: 'KY', methodCode: 'E05', gapCode: 'two', reason: 'Published controls do not match.', unblockPath: 'Prove the waste.' },
    ];
    const pack = present('KY', [candidate('E14', { claim })], gaps);
    expect(pack.VerdictEvidenceViolationCount).toBe(3);
    expect(pack.FeaturedCandidates).toEqual([]);
    expect(JSON.stringify(pack.PackSections)).not.toMatch(/waste|fraud/i);
  });

  it('shows repeat audit years as a lower bound with a closed-period question', () => {
    const pack = present('KY', [candidate('E14', { period: '2023' })]);
    expect(pack.FeaturedCandidates[0].headline)
      .toMatch(/Medicaid Cluster in at least 3 audit years through 2023 .* published reports describe/);
    expect(pack.FeaturedCandidates[0].benchmarkLabel).toBe('');
  });

  it('distinguishes a screen that ran with zero candidates from one blocked by inputs', () => {
    const gaps = [{
      stateCode: 'KY', methodCode: 'E05', gapCode: 'missing-payments',
      reason: 'No publisher control total.', unblockPath: 'Obtain the source controls.',
    }];
    const coverage = [{
      stateCode: 'KY', methodCode: 'E01', status: 'partial',
      detail: 'The spending benchmark ran and returned no review candidates. Staffing inputs remain open.',
    }];
    const pack = new EfficiencyPackPresentation('KY', { ...EFFICIENCY_PACKS, candidates: [], runs, gaps, coverage });
    pack.PresentEfficiencyPack();
    expect(pack.CoverageRows.find((row) => row.methodCode === 'E01')).toMatchObject({
      status: 'Partial coverage', candidateCount: 0, detail: expect.stringContaining('ran and returned no review candidates'),
    });
    expect(pack.CoverageRows.find((row) => row.methodCode === 'E05')).toMatchObject({
      status: 'Not run: inputs not reconciled', candidateCount: 0,
    });
  });

  it('limits the public claim ledger to measurements and public evidence fields', () => {
    const sample = candidate('E06');
    const pack = present('KY', [candidate('E06', {
      claim: {
        ...sample.claim, inputLoadIds: ['LH-private'], sourceObjectIds: ['storage/internal'],
        sourceHashes: ['private-hash'], identifiers: ['private-id'], inputs: { path: 'private-path' },
        reviewer: 'Internal reviewer', reconciliation: [
          { asOfDate: '2026-11-23', sourceRowCount: 50, result: 'Source load reconciled', loadId: 'LH-private' },
        ],
      },
    })]);
    expect(pack.FeaturedCandidates[0]).toMatchObject({
      benchmarkLabel: 'Untested on Tier A benchmarks',
      statusLabel: 'Open for review',
      claim: {
        figure: expect.arrayContaining([{ label: 'Published contract count', value: '55' }]),
        reconciliation: [{ 'Source checked as of': '2026-11-23', Result: 'Source load reconciled', 'Source rows checked': 50 }],
      },
    });
    expect(JSON.stringify(pack.FeaturedCandidates)).not.toMatch(/private|storage\/internal|Internal reviewer/);
  });

  it('withholds growth headlines whose export does not identify the growth allowance', () => {
    const legacy = { ...methodFigures.E15 };
    delete legacy.baselineBufferPercent;
    const pack = present('KY', [candidate('E15', { figures: legacy })]);
    expect(pack.PackSections.find((section) => section.methodCode === 'E15').candidates).toEqual([]);
  });

  it('uses only public, credential-free web sources', () => {
    const sample = candidate('E14');
    const claim = { ...sample.claim, sourceUris: ['/internal', 'file:///internal', 'https://user@publisher.example/report'] };
    expect(present('KY', [candidate('E14', { claim })]).FeaturedCandidates).toEqual([]);
  });

  it('offers deep links for all three states using the existing expert workspace convention', () => {
    for (const state of ['KY', 'FL', 'WV']) {
      const href = efficiencyPackHref(state);
      expect(readWorkspaceLink(href, ['legislator'])).toMatchObject({ role: 'legislator', view: 'efficiency' });
      expect(isWestVirginiaPackLink(href)).toBe(state === 'WV');
    }
    expect(isWestVirginiaPackLink('?state=WV&view=sme&go=operational')).toBe(false);
  });
});
