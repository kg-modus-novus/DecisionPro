// CodeXen-Container: v1 kind=program container=EfficiencyPackPresentation
import { EFFICIENCY_PACKS } from '../../data/alp/efficiencyPacks.js';
import { EFFICIENCY_FUNCTION_LABELS } from '../../data/alp/efficiencyFunctionLabels.js';
import {
  containsAnyTextTerm,
  EXTERNAL_PROHIBITED_TERMS,
  HEADLINE_JARGON_TERMS,
  PRODUCT_COMMENTARY_TERMS,
  PROHIBITED_HEADLINE_TERMS,
} from '../../../../../shared/briefingTextGuards.mjs';

const STATE_NAMES = { KY: 'Kentucky', FL: 'Florida', WV: 'West Virginia' };
const METHOD_LABELS = {
  E01: 'Need-adjusted peer benchmark',
  E15: 'Growth against population and prices',
  E14: 'Repeat single-audit results',
  E05: 'Fiscal-year-end spending',
  E06: 'Contract renewals and amendments',
  E07: 'Purchases near procurement thresholds',
};
const METHOD_UNBLOCK_PATHS = {
  E01: 'Reconcile Census function totals and load the population and peer-model inputs.',
  E15: 'Reconcile the Census spending series, population and both price indexes for the comparison years.',
  E14: 'Reconcile the Federal Audit Clearinghouse bulk files and link repeat results across covered audit years.',
  E05: 'Reconcile a complete fiscal-year payment series to the publisher’s control totals and confirm the date field.',
  E06: 'Reconcile the source contract count and verify versions, renewals and published procurement fields.',
  E07: 'Confirm the applicable procurement thresholds by fiscal year and reconcile the payment counts around each threshold.',
};
// Lead with functional series reviewed during pack preparation. Other candidates
// stay available under their methods.
const FEATURED_GROWTH_FUNCTIONS = { KY: 'SF0264', FL: 'SF0192', WV: 'SF0281' };
const BENCHMARK_PENDING_METHODS = new Set(['E01', 'E15', 'E06']);
const COVERAGE_LABELS = {
  run: 'Run',
  partial: 'Partial coverage',
  'not-run': 'Not run: inputs not reconciled',
};
const NOT_RUN_MESSAGE = COVERAGE_LABELS['not-run'];
const LEDGER_FIGURE_LABELS = {
  E01: {
    actual: 'Observed value', expectedLow: 'Lower peer estimate', expectedHigh: 'Upper peer estimate',
  },
  E15: {
    baseYear: 'Base year', year: 'Comparison year', growthPercent: 'Observed growth (%)',
    baselineLow: 'Lower baseline growth (%)', baselineHigh: 'Upper baseline growth (%)',
    baselineBufferPercent: 'Growth allowance (%)',
  },
  E14: { consecutiveYears: 'Minimum number of audit years' },
  E05: { lastMonthPercent: 'Final month share (%)', peerMedianPercent: 'Peer median share (%)' },
  E06: {
    contractCount: 'Published contract count', amendedCount: 'Contracts with at least three changes',
    otherAuthorityCount: 'Contracts citing other procurement authority', expiringCount: 'Contracts expiring within 90 days',
  },
  E07: {
    windowLower: 'Lower payment bound ($)', threshold: 'Procurement threshold ($)',
    observedCount: 'Observed payments', predictedCount: 'Predicted payments',
  },
};
const CONTRACT_COVERAGE = {
  FL: 'Coverage is limited to the fields and contracts returned by Florida’s published search.',
  WV: 'Coverage is limited to West Virginia’s statewide contract directory.',
};
const GRADES = {
  1: 'Grade 1 · Reconciled',
  2: 'Grade 2 · Measured with uncertainty',
  3: 'Grade 3 · Indicative',
};
const MINIMUM_GROUP = 11;
const MAX_FEATURED_CANDIDATES = 5;
const NUMBER = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const formatNumber = (value) => NUMBER.format(value);
const LEDGER_NUMBER = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });
const LEDGER_YEAR_FIELDS = new Set(['year', 'baseYear']);
const formatPercent = (value) => `${formatNumber(value)}%`;
const formatDollars = (value) => `$${formatNumber(value)}`;
const formatRange = ([low, high]) => `${formatNumber(low)} to ${formatNumber(high)}`;
const hasNumbers = (figures, fields) => fields.every((field) => Number.isFinite(figures[field]));
const isPublicSourceUri = (href) => {
  if (typeof href !== 'string' || !URL.canParse(href)) return false;
  const url = new URL(href);
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
};
const hasExternalTerm = (value) => containsAnyTextTerm(value, EXTERNAL_PROHIBITED_TERMS);
const prohibitedHeadlineTerms = [...PROHIBITED_HEADLINE_TERMS, ...PRODUCT_COMMENTARY_TERMS];
const headlineJargon = HEADLINE_JARGON_TERMS.map((term) => new RegExp(`\\b${term}s?\\b`, 'i'));
const hasHeadlineTerm = (text) => containsAnyTextTerm(text, prohibitedHeadlineTerms)
  || headlineJargon.some((pattern) => pattern.test(text));
const hasVerdictTerm = (text) => containsAnyTextTerm(text, PROHIBITED_HEADLINE_TERMS);
const isPublishableGap = (gap) =>
  !hasExternalTerm(gap) && !hasVerdictTerm([gap.reason, gap.unblockPath]);

const functionName = (code) => {
  const label = EFFICIENCY_FUNCTION_LABELS[code];
  if (!label || hasHeadlineTerm(label) || hasExternalTerm(label)) return `state function ${code}`;
  const parts = label.split(' / ');
  const detail = parts.at(-1);
  const functionLabel = detail === 'Current Operations' ? parts.at(-2) : detail;
  const shortened = functionLabel.replace(/^Total (?:To )?/i, '').replace(/, NEC$/, '');
  if (code === 'SF0135') return 'Transfers to local government';
  if (detail === 'Current Operations') return shortened + ' (operations)';
  return shortened;
};
const getPeriodEndYear = (period) => Number(period.match(/\d{4}/g)?.at(-1) ?? 0);
const compareCandidatePeriods = (left, right) =>
  getPeriodEndYear(right.period) - getPeriodEndYear(left.period)
  || right.period.localeCompare(left.period)
  || left.id.localeCompare(right.id);

const HEADLINE_TEMPLATES = {
  E01: (f, state, period) => {
    if (!f.functionCode || !f.measure || !hasNumbers(f, ['actual', 'expectedLow', 'expectedHigh'])) return '';
    const staffing = f.measure.toLowerCase() === 'fte';
    const actual = staffing ? formatNumber(f.actual) : formatDollars(f.actual);
    const unit = staffing ? 'full-time equivalents per 10,000 residents' : 'per resident';
    const range = staffing
      ? formatRange([f.expectedLow, f.expectedHigh])
      : `${formatDollars(f.expectedLow)} to ${formatDollars(f.expectedHigh)}`;
    const activity = staffing ? 'had' : 'spent';
    return `${state} ${activity} ${actual} ${unit} for ${functionName(f.functionCode)} in ${period}, against a peer-based range of ${range} — which duties account for the difference?`;
  },
  E15: (f, state) => {
    if (!f.functionCode || !f.measure || !hasNumbers(f, ['baseYear', 'year', 'growthPercent', 'baselineLow', 'baselineHigh', 'baselineBufferPercent'])) return '';
    const staffing = f.measure.toLowerCase() === 'fte';
    const measure = staffing ? 'staffing' : 'spending';
    const drivers = staffing ? 'population growth' : 'population growth and prices';
    const buffer = formatPercent(f.baselineBufferPercent) + ' growth allowance';
    return `${state} ${measure} for ${functionName(f.functionCode)} rose ${formatPercent(f.growthPercent)} from ${f.baseYear} to ${f.year}. The ${f.baseYear} baseline, using ${drivers} with and without a ${buffer}, implies ${formatPercent(f.baselineLow)} to ${formatPercent(f.baselineHigh)} growth over the same period — what accounts for the difference?`;
  },
  E14: (f, state, period) => {
    if (!f.aln || !hasNumbers(f, ['consecutiveYears'])) return '';
    const program = f.clusterName && !hasHeadlineTerm(f.clusterName) && !hasExternalTerm(f.clusterName)
      ? f.clusterName
      : 'federal program ' + f.aln;
    const reference = /^\d{4}-\d{2,5}$/.test(f.findingReference ?? '') ? ' (finding ' + f.findingReference + ')' : '';
    return `Published single audits for ${state} reported a repeat issue${reference} for ${program} in at least ${formatNumber(f.consecutiveYears)} audit years through ${period} — which corrective actions did the published reports describe?`;
  },
  E05: (f, state, period) => {
    if (!f.agencyCode || !f.objectClass || !hasNumbers(f, ['lastMonthPercent', 'peerMedianPercent'])) return '';
    return `${state} agency ${f.agencyCode} recorded ${formatPercent(f.lastMonthPercent)} of spending for category ${f.objectClass} in the final month of ${period}, against a peer median of ${formatPercent(f.peerMedianPercent)} — what drives the timing?`;
  },
  E06: (f, state, period, stateCode) => {
    if (stateCode === 'WV') {
      if (!hasNumbers(f, ['amendedCount'])) return '';
      const expiration = Number.isFinite(f.expiringCount)
        ? `, and ${formatNumber(f.expiringCount)} of those expire within 90 days`
        : '';
      return `At least ${formatNumber(f.amendedCount)} statewide contracts in ${state} carry three or more change orders${expiration} as of ${period} — which are scheduled for re-bid?`;
    }
    if (!f.agencyCode || !hasNumbers(f, ['contractCount', 'amendedCount'])) return '';
    const authority = Number.isFinite(f.otherAuthorityCount)
      ? ` and ${formatNumber(f.otherAuthorityCount)} used published procurement authority other than competitive bidding`
      : '';
    return `Of ${formatNumber(f.contractCount)} contracts reviewed for ${state} agency ${f.agencyCode} in ${period}, ${formatNumber(f.amendedCount)} had at least three amendments${authority} — when are they next due for competition?`;
  },
  E07: (f, state, period) => {
    if (!f.agencyCode || !hasNumbers(f, ['windowLower', 'threshold', 'observedCount', 'predictedCount'])) return '';
    return `${state} agency ${f.agencyCode} reported ${formatNumber(f.observedCount)} payments from ${formatDollars(f.windowLower)} to just below ${formatDollars(f.threshold)} in ${period}, against ${formatNumber(f.predictedCount)} predicted by the surrounding pattern — what accounts for the amounts in that interval?`;
  },
};

export class EfficiencyPackPresentation {
  constructor(stateCode, packExport = EFFICIENCY_PACKS) {
    // Each render stages its own immutable input and uses isolated run fields.
    this.StateCode = Object.hasOwn(STATE_NAMES, stateCode) ? stateCode : '';
    this.Export = packExport?.schema === 'decisionpro/efficiency-packs/v1'
      && packExport.loadClass === 'REAL'
      && Array.isArray(packExport.candidates)
      && Array.isArray(packExport.gaps)
      && Array.isArray(packExport.runs)
      ? packExport
      : EFFICIENCY_PACKS;
    this.InitializePackPresentation();
  }

  PresentEfficiencyPack() {
    this.InitializePackPresentation();
    this.ReadPackExport();
    this.SelectPackCandidates();
    this.SelectPackGaps();
    this.FillGovernedHeadlines();
    this.ArePackTextsFreeOfProhibitedTerms();
    this.WithholdViolatingEvidence();
    this.SelectOpenForReviewStatus();
    this.ComposePackSections();
    this.ComposeCoverageTable();
    this.SelectFeaturedCandidates();
    this.ComposeAdditionalCandidates();
    this.ComposeFloridaCalibration();
  }

  InitializePackPresentation() {
    this.StateName = STATE_NAMES[this.StateCode] ?? '';
    this.PackStates = Object.entries(STATE_NAMES).map(([code, name]) => ({
      code, name, active: code === this.StateCode,
    }));
    this.ExportedCandidates = [];
    this.ExportedGaps = [];
    this.CompletedMethods = [];
    this.ExportedCoverage = [];
    this.PackGaps = [];
    this.CoverageRows = [];
    this.CandidateStatusLabel = '';
    this.VerdictEvidenceViolationCount = 0;
    this.PackCandidates = [];
    this.HeadlineTemplates = HEADLINE_TEMPLATES;
    this.FilledHeadlines = [];
    this.HeadlineTermViolationCount = 0;
    this.ExternalTermViolationCount = 0;
    this.SuppressedGroupCount = 0;
    this.PackSections = [];
    this.FeaturedCandidates = [];
    this.CalibrationSections = [];
    this.PresentationErrors = [];
  }

  ReadPackExport() {
    this.ExportedCandidates = this.Export.candidates;
    this.ExportedGaps = this.Export.gaps;
    this.CompletedMethods = this.Export.runs.map((run) => run.methodCode);
    this.ExportedCoverage = Array.isArray(this.Export.coverage) ? this.Export.coverage : [];
  }

  SelectPackGaps() {
    this.PackGaps = this.ExportedGaps.filter((gap) => gap.stateCode === this.StateCode);
  }

  SelectPackCandidates() {
    this.PackCandidates = this.ExportedCandidates.filter((row) =>
      row.stateCode === this.StateCode && Object.hasOwn(METHOD_LABELS, row.methodCode),
    );
    this.SuppressedGroupCount = this.PackCandidates.filter((row) => row.groupCount < MINIMUM_GROUP).length;
    this.PackCandidates = this.PackCandidates.filter((row) =>
      row.groupCount >= MINIMUM_GROUP
      && Object.hasOwn(GRADES, row.claim?.confidenceGrade)
      && row.claim.sourceUris?.some(isPublicSourceUri)
      && row.period
      && row.asOfDate
      && (row.claim.confidenceGrade !== 3 || row.methodCode === 'E14'),
    );
  }

  FillGovernedHeadlines() {
    this.FilledHeadlines = this.PackCandidates.map((row) => ({
      row,
      headline: this.HeadlineTemplates[row.methodCode](row.figures, this.StateName, row.period, this.StateCode),
    }));
  }

  ArePackTextsFreeOfProhibitedTerms() {
    this.FilledHeadlines = this.FilledHeadlines.map(({ row, headline }) => ({
      row,
      headline,
      violatesHeadlineTerms: hasHeadlineTerm(headline),
      violatesExternalTerms: hasExternalTerm(row) || hasExternalTerm(headline),
      violatesVerdictTermsInLimits: hasVerdictTerm(row.claim.limits),
    }));
    this.HeadlineTermViolationCount = this.FilledHeadlines.filter((row) => row.violatesHeadlineTerms).length;
    this.ExternalTermViolationCount = this.FilledHeadlines.filter((row) => row.violatesExternalTerms).length
      + this.PackGaps.filter((gap) => hasExternalTerm(gap)).length;
    this.VerdictEvidenceViolationCount = this.FilledHeadlines.filter((row) => row.violatesVerdictTermsInLimits).length
      + this.PackGaps.filter((gap) => hasVerdictTerm([gap.reason, gap.unblockPath])).length;
  }

  WithholdViolatingEvidence() {
    this.PresentationErrors = this.FilledHeadlines.filter(
      (row) => !row.headline || row.violatesHeadlineTerms || row.violatesExternalTerms || row.violatesVerdictTermsInLimits,
    ).map(({ row }) => row.methodCode).concat(
      this.PackGaps.filter((gap) => !isPublishableGap(gap))
        .map((gap) => gap.methodCode),
    );
    this.FilledHeadlines = this.FilledHeadlines.filter(
      (row) => row.headline && !row.violatesHeadlineTerms && !row.violatesExternalTerms && !row.violatesVerdictTermsInLimits,
    );
  }

  SelectOpenForReviewStatus() {
    this.CandidateStatusLabel = 'Open for review';
  }

  ComposePackSections() {
    if (!this.StateCode) return;
    this.PackSections = Object.entries(METHOD_LABELS).map(([methodCode, title]) => ({
      methodCode,
      title,
      coverage: methodCode === 'E06' ? CONTRACT_COVERAGE[this.StateCode] ?? '' : '',
      candidates: this.FilledHeadlines.filter(({ row }) => row.methodCode === methodCode).map(({ row, headline }) => ({
        id: `${methodCode}|${row.subjectKey}|${row.period}`,
        methodTitle: title,
        functionCode: row.figures.functionCode ?? '',
        benchmarkLabel: BENCHMARK_PENDING_METHODS.has(methodCode) ? 'Untested on Tier A benchmarks' : '',
        statusLabel: this.CandidateStatusLabel,
        headline,
        period: row.period,
        asOfDate: row.asOfDate,
        sources: row.claim.sourceUris.filter(isPublicSourceUri).map((href, index) => ({
          href,
          label: `Source ${index + 1} · ${new URL(href).hostname}`,
        })),
        gradeLabel: GRADES[row.claim.confidenceGrade],
        rangeNote: methodCode === 'E15' && row.claim.range?.length === 2
          ? `The difference between growth and baseline ranges from ${formatRange(row.claim.range)} percentage points across the comparison scenarios.`
          : '',
        claim: {
          formula: row.claim.formula ?? '',
          valueBasis: row.claim.valueBasis ?? '',
          limits: row.claim.limits ?? [],
          figure: Object.entries(LEDGER_FIGURE_LABELS[methodCode])
            .filter(([field]) => Number.isFinite(row.figures[field]))
            .map(([field, label]) => ({
              label,
              value: LEDGER_YEAR_FIELDS.has(field) ? String(row.figures[field]) : LEDGER_NUMBER.format(row.figures[field]),
            })),
          reconciliation: (row.claim.reconciliation ?? []).map(({ asOfDate, result, sourceRowCount }) => ({
            'Source checked as of': asOfDate,
            Result: result,
            'Source rows checked': sourceRowCount,
          })),
        },
      })).sort(compareCandidatePeriods),
      gaps: this.PackGaps.filter((gap) => gap.methodCode === methodCode && isPublishableGap(gap)),
      unblockPath: METHOD_UNBLOCK_PATHS[methodCode],
    })).map((section) => ({
      ...section,
      gaps: section.gaps.length > 0 || (this.CompletedMethods.includes(section.methodCode)
        && !this.PresentationErrors.includes(section.methodCode))
        ? section.gaps
        : [{
          gapCode: 'pending',
          reason: 'No completed screen with publishable, reconciled evidence is available.',
          unblockPath: section.unblockPath,
        }],
    }));
  }

  ComposeCoverageTable() {
    this.CoverageRows = this.PackSections.map((section) => {
      const exported = this.ExportedCoverage.find((row) => row.stateCode === this.StateCode && row.methodCode === section.methodCode);
      // A completed job can consist entirely of Gaps. Export coverage can establish
      // a clean zero even when another source needed by the same method was withheld.
      const status = exported?.status ?? (section.candidates.length
        ? (section.gaps.length ? 'partial' : 'run')
        : (section.gaps.length || this.PresentationErrors.includes(section.methodCode) ? 'not-run' : 'run'));
      const detail = exported?.detail ?? '';
      return {
        methodCode: section.methodCode,
        title: section.title,
        status: Object.hasOwn(COVERAGE_LABELS, status) ? COVERAGE_LABELS[status] : NOT_RUN_MESSAGE,
        detail: hasExternalTerm(detail) || hasVerdictTerm(detail) ? '' : detail,
        candidateCount: section.candidates.length,
      };
    });
    this.PackSections = this.PackSections.map((section, index) => ({
      ...section,
      emptyMessage: section.candidates.length || this.CoverageRows[index].detail
        ? ''
        : this.CoverageRows[index].status === NOT_RUN_MESSAGE
          ? NOT_RUN_MESSAGE
          : 'The screen returned no review candidates.',
    }));
  }

  SelectFeaturedCandidates() {
    this.FeaturedCandidates = this.PackSections.flatMap((section) => {
      if (section.methodCode === 'E15') {
        return section.candidates.filter((candidate) =>
          candidate.functionCode === FEATURED_GROWTH_FUNCTIONS[this.StateCode],
        ).slice(0, 1);
      }
      return section.candidates.slice(0, 1);
    }).slice(0, MAX_FEATURED_CANDIDATES);
  }

  ComposeAdditionalCandidates() {
    this.PackSections = this.PackSections.map((section) => ({
      ...section,
      additionalCandidates: section.candidates.filter((candidate) => !this.FeaturedCandidates.includes(candidate)),
    })).map((section) => ({
      ...section,
      additionalCandidatesLabel: section.additionalCandidates.length === 1
        ? '1 more review candidate'
        : `${formatNumber(section.additionalCandidates.length)} more review candidates`,
    }));
  }

  ComposeFloridaCalibration() {
    if (this.StateCode !== 'FL' || !this.Export.floridaBudgetComparison
      || !isPublicSourceUri(this.Export.floridaBudgetComparison.sourceUri)
      || hasExternalTerm(this.Export.floridaBudgetComparison)
      || hasVerdictTerm(this.Export.floridaBudgetComparison.limits)) return;
    this.CalibrationSections = [{
      ...this.Export.floridaBudgetComparison,
      title: 'Florida budget baseline illustration',
      gradeLabel: GRADES[2],
    }];
  }
}
