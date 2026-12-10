// CodeXen-Container: v1 kind=object container=EfficiencyReviewCandidateOwner owns=efficiency-review-candidate
import type pg from 'pg';
import { EFFICIENCY_AUDIT_CLUSTER_NAMES, EFFICIENCY_METHOD_REFERENCES } from '../lib/efficiencyMethodReferences.js';
import type {
  ConfirmedThresholdApplicability, DiscretionaryClassReference, EfficiencyMethodReferences, PublishedThresholdAuthority,
} from '../lib/efficiencyMethodReferences.js';
import { containsAnyTextTerm, EXTERNAL_PROHIBITED_TERMS } from '../../../shared/briefingTextGuards.mjs';
import { CompleteLoadHistory, InsertLoadHistory, newId, WithEfficiencyLoadHistoryLock } from '../atoms/LoadHistoryAtoms.js';
import { readEfficiencyCandidateInputs, WITHHELD } from '../lib/efficiencyCandidateInputs.js';
import type {
  AuditRow, BandRow, ContractRow, EfficiencyInputs, EvidenceRow, FunctionRow, NeedRow, PopulationRow, PriceRow, SourceEvidence, SpendingRow,
} from '../lib/efficiencyCandidateInputs.js';
import { measureBunching } from '../lib/stats/bunching.js';
import { measureIndexedGrowth } from '../lib/stats/indices.js';
import { predictLeaveOneOut } from '../lib/stats/leastSquares.js';

const packStates = ['KY', 'FL', 'WV'] as const;
const states = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
const minimumGroup = 11;
const baselineBuffer = 0.05;
const needDrivers = ['LAND', 'AGE', 'POVERTY'];
const methodVersion = '1.1.0';
const growthMethodVersion = '1.2.0';
const growthBaselineWindow = {
  primaryLag: 10,
  earliestLag: 15,
  latestLag: 5,
  minimumControlSeparation: 2,
} as const;
const stateFinanceExpenditureTotals = new Set(['SF0132', 'SF0133', 'SF0134', 'SF0135', 'SF0175', 'SF0176', 'SF0177', 'SF0178']);
const censusSeriesBreaks = [{ code: 'SF0358', firstYearAfterBreak: 2022 }];
const censusExpenditureFamilyByCode = new Map<string, string>(Object.entries({
  SF0181: 'SF0180',
  SF0187: 'SF0186',
  SF0193: 'SF0192',
  SF0199: 'SF0198',
  SF0205: 'SF0204',
  SF0211: 'SF0210',
  SF0217: 'SF0216',
  SF0223: 'SF0222',
  SF0229: 'SF0228',
  SF0235: 'SF0234',
  SF0241: 'SF0240',
  SF0247: 'SF0246',
  SF0253: 'SF0252',
  SF0259: 'SF0258',
  SF0265: 'SF0264',
  SF0276: 'SF0275',
  SF0282: 'SF0281',
  SF0288: 'SF0287',
  SF0294: 'SF0293',
  SF0300: 'SF0299',
  SF0306: 'SF0305',
  SF0312: 'SF0311',
  SF0318: 'SF0317',
  SF0324: 'SF0323',
  SF0330: 'SF0329',
  SF0336: 'SF0335',
  SF0342: 'SF0341',
  SF0348: 'SF0347',
  SF0371: 'SF0370',
  SF0377: 'SF0376',
  SF0383: 'SF0382',
  SF0389: 'SF0388',
  SF0395: 'SF0394',
  SF0404: 'SF0403',
  SF0411: 'SF0410',
  SF0418: 'SF0417',
  SF0425: 'SF0424',
  SF0432: 'SF0431'
}));
const wvHighwaysSource = 'https://transportation.wv.gov/agencies/highways';
const facReportCode = /^\d{4}-\d{2}-(?:CENSUS|GSAFAC)-\d{10}$/;
const facReportUrl = 'https://app.fac.gov/dissemination/summary/';
const facOmbSupplement = 'https://www.fac.gov/assets/compliance/2024-Compliance-Supplement.pdf';
const sourceDate = /^\d{4}-\d{2}-\d{2}$/;
const publicCode = /^[a-z\d][a-z\d._-]{0,63}$/i;
const formulas = {
  E01: 'Fit a separate held-out-state least-squares model for each year and function on population, land area, age and poverty. Take the envelope of current and projected historical 95% prediction intervals.',
  E05: 'Divide last-month, last-week and third-quarter closing-month paid amounts by annual paid amounts. Compare each of five closed fiscal years with the agency median for non-final months in those years, the annual peer median and the placebo.',
  E06: 'Count each published contract once, with distinct counts for repeated amendments, cited other authority and term ending within 90 days where the source provides those fields.',
  E07: 'Fit a cubic to equal-width purchase-amount bands away from a cited threshold. Subtract predicted counts from observed counts below the threshold and compare with missing counts above and two placebo boundaries.',
  E14: 'Link published prior references within the same state, auditee and federal program, requiring adjacent audit years. Compare chain lengths across states with the same program.',
  E15: 'Compound population and price ratios with the documented buffer, then subtract baseline growth from nominal growth in percentage points. Compare the residual with the state-peer median for each variant.',
} as const;

export type EfficiencyMethod = keyof typeof formulas;
type PackState = typeof packStates[number];
type SourceGapTemplate = { states: readonly PackState[]; methods: EfficiencyMethod[]; reason: string; unblockPath: string };

// Only candidate-owner methods decide whether missing source inputs leave a Gap.
const SOURCE_GAP_TEMPLATES:Record<string, SourceGapTemplate> = {
  'efficiency-spending-ky': {
    states: ['KY'], methods: ['E05', 'E07'],
    reason: 'Kentucky Open Door vendor payments lack a reconciled control on the same payment scope. The annual ledger and vendor-detail extracts cover different populations.',
    unblockPath: 'Confirm which posted payments are represented in both extracts and obtain a control total for that same scope.',
  },
  'efficiency-spending-fl': {
    states: ['FL'], methods: ['E05', 'E07'],
    reason: 'The Florida vendor-payment archive lacks a matched published statewide payment control total or count.',
    unblockPath: 'Obtain a same-period Florida Department of Financial Services control with the archive’s payment coverage and confirm the payment-date field.',
  },
  'efficiency-spending-wv': {
    states: ['WV'], methods: ['E05', 'E07'],
    reason: 'The West Virginia checkbook has no reconciled payment history for this screen.',
    unblockPath: 'Obtain a supported checkbook read and matching payment counts and amounts for the full fiscal years.',
  },
  'efficiency-contracts-ky': {
    states: ['KY'], methods: ['E06'],
    reason: 'The Kentucky Open Door contract register has no reconciled snapshot.',
    unblockPath: 'Confirm the published count, complete register coverage and contract version fields.',
  },
  'efficiency-contracts-fl': {
    states: ['FL'], methods: ['E06'],
    reason: 'Submitting the Florida FACTS Search indicates agreement to its terms. A reconciled direct extract remains unavailable.',
    unblockPath: 'Obtain a Florida Department of Financial Services extract and matching record counts through an authorized channel.',
  },
  'efficiency-contracts-wv': {
    states: ['WV'], methods: ['E06'],
    reason: 'The West Virginia statewide contracts directory has no reconciled snapshot.',
    unblockPath: 'Confirm the complete directory count and the coverage of published terms and change orders.',
  },
  'efficiency-load-asfin': {
    states: packStates, methods: ['E01', 'E15'],
    reason: 'The Census state-government finance source has no reconciled comparison series.',
    unblockPath: 'Reconcile the comparable state-function expenditure years against the Census releases.',
  },
  'efficiency-load-aspep-fte': {
    states: packStates, methods: ['E01', 'E15'],
    reason: 'The Census state-government employment source has no reconciled staffing series.',
    unblockPath: 'Reconcile comparable Census full-time-equivalent counts across states and functions.',
  },
  'efficiency-load-population': {
    states: packStates, methods: ['E01', 'E15'],
    reason: 'A reconciled state population series is unavailable.',
    unblockPath: 'Confirm Census population estimates for the comparison years across all states.',
  },
  'efficiency-load-prices': {
    states: packStates, methods: ['E01', 'E15'],
    reason: 'Reconciled price indexes are unavailable for the baseline scenarios.',
    unblockPath: 'Reconcile the required years of both annual price series to the publishers’ releases.',
  },
  'efficiency-load-needs': {
    states: packStates, methods: ['E01'],
    reason: 'The peer model’s land area, age and poverty inputs have no reconciled series.',
    unblockPath: 'Reconcile the peer-model inputs across states and comparison years.',
  },
  'efficiency-load-fac-single-audits': {
    states: packStates, methods: ['E14'],
    reason: 'The Federal Audit Clearinghouse bulk data has no reconciled statewide audit series.',
    unblockPath: 'Reconcile the bulk records to the publisher release and confirm coverage for the audit years.',
  },
};
type Figure = Record<string, string | number>;
type Measured = {
  state: PackState; subjectKey: string; period: string; groupCount: number;
  figures: Figure; inputs: unknown; range: number[]; evidence: SourceEvidence[];
  valueBasis: string; identifiers: string[]; limits: string[]; citationUris?: string[]; auditLinkKeys?: string[];
};
type CandidateRow = {
  state_code: PackState; subject_key: string; period: string; as_of_date: string;
  group_count: number; figures: Figure;
};
type LedgerRow = {
  state_code: PackState; subject_key: string; period: string;
  claim: {
    formulaId: string; methodVersion: string; formula: string; inputLoadIds: string[]; inputs: unknown;
    figure: Figure; range: number[]; confidenceGrade: number; reviewer: string;
    sourceUris: string[]; sourceObjectIds: string[]; sourceHashes: string[];
    identifiers: string[]; valueBasis: string; period: string; asOfDate: string;
    reconciliation: { loadId: string; sourceRowCount: number; asOfDate: string; result: string }[];
    limits: string[];
  };
};
type GapRow = { state_code: PackState; gap_code: string; reason: string; unblock_path: string };
type IndexedVariant = {
  baseYear: number; priceIndex: string; buffer: number; state: string; inputAmount: number;
  basePopulation: number; population: number; basePrice: number; price: number; currentAmount: number;
  result: ReturnType<typeof measureIndexedGrowth>;
};
type BaselineCohort = {
  exemplar: EvidenceRow<FunctionRow>; latestYear: number; primaryYear: number; baselineYears: number[];
  evidence: SourceEvidence[]; variants: IndexedVariant[];
};
type PeerCase = {
  functionCode: string; year: number; measure: string;
  peers: { state: string; amount: number; perResident: number; predictors: number[];
    provenance: SourceEvidence[] }[];
  predictions: ReturnType<typeof predictLeaveOneOut>;
};
type PeerSensitivityVariant = {
  baseYear: number; indexCode: string; buffer: number; basePrice: number; currentPrice: number;
  baseLow: number; baseHigh: number; projectedLow: number; projectedHigh: number;
};
type FunctionCohort = EvidenceRow<FunctionRow>[];
type IndexedComparison = { variant: IndexedVariant; peerMedian: number };
type BaselinePeerInputs = {
  state: string; currentAmount: number; population: number;
  baseYears: { year: number; amount: number; population: number }[];
};
const initialPeerCase: PeerCase = { functionCode: '', year: 0, measure: '', peers: [], predictions: [] };
const initialBaselineCohort: BaselineCohort = {
  exemplar: {
    state: '', functionCode: '', year: 0, measure: '', amount: 0,
    evidence: { loadId: '', uri: '', date: '', rowCount: 0, objects: [] },
  },
  latestYear: 0, primaryYear: 0, baselineYears: [], evidence: [], variants: [],
};
type ThresholdRule = ConfirmedThresholdApplicability & { authority: PublishedThresholdAuthority };
type BandEstimate = { value: ReturnType<typeof measureBunching>; bands: EvidenceRow<BandRow>[] };
const INITIAL_THRESHOLD_RULE: ThresholdRule = {
  state: 'KY', authorityId: '', agencyCode: '', fiscalYear: 0, window: 0, bandWidth: 0,
  grain: 'purchase-order', evidence: { loadId: '', uri: '', date: '', rowCount: 0, objects: [] },
  authority: { id: '', state: 'KY', citation: '', uri: '', threshold: 0, version: '', scope: '' },
};
const BUNCHING_BOOTSTRAP_SEED = 1123;
const INITIAL_BAND_ESTIMATE: BandEstimate = {
  bands: [], value: { observedBelow: 0, predictedBelow: 0, observedAbove: 0, predictedAbove: 0,
    belowDifference: 0, aboveDifference: 0, belowRange: [0, 0], aboveRange: [0, 0] },
};
type MethodCoverage = 'run' | 'partial' | 'not-run';
type ClassifiedSpending = EvidenceRow<SpendingRow> & { classification: DiscretionaryClassReference };
type AnnualTiming = {
  state: PackState; agencyCode: string; objectClass: string; fiscalYear: number; annualAmount: number;
  paymentCount: number; lastMonthPercent: number; lastWeekPercent: number; placeboPercent: number;
  nonFinalMonthPercents: number[];
  evidence: SourceEvidence[]; classification: DiscretionaryClassReference;
};
type TimingComparison = AnnualTiming & {
  ownMedianPercent: number; peerMedianPercent: number; peerCount: number;
  observations: AnnualTiming[]; lastMonthShareIsAboveOwnHistoryAndPeers: boolean;
};
type PublishedAudit = EvidenceRow<AuditRow>;
type AuditChain = { row: PublishedAudit; chain: PublishedAudit[] };
const INITIAL_AUDIT: PublishedAudit = {
  state: '', ein: '', year: 0, aln: '', ref: '', repeated: false, priorRef: '', reportId: '', requirementCode: '',
  evidence: { loadId: '', uri: '', date: '', rowCount: 0, objects: [] },
};
const INITIAL_AUDIT_CHAIN: AuditChain = { row: INITIAL_AUDIT, chain: [] };
type PublishedContract = EvidenceRow<ContractRow>;

const isPackState = (state: string): state is PackState => packStates.some(code => code === state);
const numberOrder = (left: number, right: number) => left - right;

function comparePublishedCount(left: number | typeof WITHHELD, right: number | typeof WITHHELD) {
  if (left === right) return 0;
  if (left === WITHHELD) return 1;
  if (right === WITHHELD) return -1;
  return right - left;
}


function groupRows<T>(rows: T[], keyFor: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyFor(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function median(values: number[]) {
  const sorted = [...values].sort(numberOrder);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function hasSafeCount(count: number, total: number) {
  return (count === 0 || count >= minimumGroup) && (total === count || total - count >= minimumGroup);
}

// Kentucky Constitution, section 169. State fiscal years begin July 1.
// https://apps.legislature.ky.gov/Law/Constitution/Constitution/ViewConstitution?rsn=196
function kentuckyFiscalYear(date: string) {
  return Number(date.slice(0, 4)) + (Number(date.slice(5, 7)) >= 7 ? 1 : 0);
}

function isSafeCitationUri(uri: string) {
  return /^https:\/\//i.test(uri) && !/[?@#]/.test(uri.replace(/^https:\/\//i, ''));
}

function isSafeSource(evidence: SourceEvidence) {
  return sourceDate.test(evidence.date) && evidence.rowCount > 0 && evidence.objects.length > 0 &&
    isSafeCitationUri(evidence.uri) && (evidence.publicationUris ?? []).every(isSafeCitationUri) &&
    evidence.objects.every(object => object.id.length > 0 && /^[a-f\d]{64}$/i.test(object.hash));
}

function makeGap(state: PackState, code: string, reason: string, unblockPath: string): GapRow {
  return { state_code: state, gap_code: code, reason, unblock_path: unblockPath };
}

const emptyInputs = (): EfficiencyInputs =>
  ({ succeededRequests: [], sourceLoadIds: [], functions: [], population: [], needs: [], prices: [], audits: [], spending: [], bands: [], contracts: [] });

export class EfficiencyReviewCandidateOwner {
  // An owner instance belongs to one batch CLI invocation. Method slices never
  // share mutable container fields across invocations.
  private readonly Client: Pick<pg.PoolClient, 'query'>;
  private MethodCode: EfficiencyMethod = 'E01';
  private MethodRequestId = '';
  private MethodDetectionIsRunning = false;
  private MethodDetection = async () => {};
  private PeerSpendingComparisonCount = 0;
  private MethodVersion = methodVersion;
  private InputLoadIds: string[] = [];
  private InputRows = emptyInputs();
  private PeerRows: PeerCase[] = [];
  private PopulationByStateYear = new Map<string, EvidenceRow<PopulationRow>>();
  private NeedByStateYearDriver = new Map<string, EvidenceRow<NeedRow>>();
  private PricesByIndex = new Map<string, EvidenceRow<PriceRow>[]>();
  private FunctionCohorts: FunctionCohort[] = [];
  private FunctionCohort: FunctionCohort = [];
  private FunctionYears = new Map<string, FunctionCohort>();
  private PeerHistorySeries: PeerCase[][] = [];
  private CurrentPeerCase = initialPeerCase;
  private BaselinePeerCases: PeerCase[] = [];
  private PeerPriceSeries: EvidenceRow<PriceRow>[][] = [];
  private PeerSensitivityVariants: PeerSensitivityVariant[] = [];
  private PeerComparisonCount = 0;
  private PackState: PackState = 'KY';
  private FunctionStaffingIsAboveNeedAdjustedExpectation = false;
  private GrowthIsAboveBaselineRange = false;
  private PeerStatePosition: number | typeof WITHHELD = WITHHELD;
  private CohortEvidence: SourceEvidence[] = [];
  private BaselineRows: IndexedVariant[] = [];
  private BaselineCohorts: BaselineCohort[] = [];
  private CurrentBaselineCohort = initialBaselineCohort;
  private ComparableGrowthYears: number[] = [];
  private PrimaryGrowthBaselineYear = 0;
  private EarlierGrowthBaselineYear = 0;
  private LaterGrowthBaselineYear = 0;
  private BaselineYears: number[] = [];
  private CurrentFunctionYear = 0;
  private BaselinePriceSeries: [string, EvidenceRow<PriceRow>[]][] = [];
  private BaselineComparisons: IndexedComparison[] = [];
  private DisplayedBaselineComparisons: IndexedComparison[] = [];
  private FunctionSeriesCrossesKnownCensusBreak = false;
  private SelectedGrowthScopeKeys = new Set<string>();
  private CandidateWriteCounts = { candidates: 0, claims: 0, gaps: 0 };
  private BaselinePeerInputRows: BaselinePeerInputs[] = [];
  private ExpectedValues: number[] = [];
  private Residuals: number[] = [];
  private SensitivityRange: number[] = [];
  private ClassifiedSpendingGroups: ClassifiedSpending[][] = [];
  private SpendingMonths: ClassifiedSpending[] = [];
  private FinalSpendingMonth: ClassifiedSpending[] = [];
  private PlaceboSpendingMonth: ClassifiedSpending[] = [];
  private FiscalAnnualAmount = 0;
  private FiscalAnnualPaymentCount = 0;
  private LastWeekAmount = 0;
  private LastMonthShareCanBeCompared = false;
  private AnnualTimingRows: AnnualTiming[] = [];
  private TimingComparisons: TimingComparison[] = [];
  private TimingComparisonWindows: TimingComparison[][] = [];
  private TimingWindow: TimingComparison[] = [];
  private LastMonthShareIsAboveOwnHistoryAndPeers = false;
  private DiscretionaryClasses: readonly DiscretionaryClassReference[] = [];
  private ThresholdAuthorities: readonly PublishedThresholdAuthority[] = [];
  private ConfirmedThresholdApplicability: readonly ConfirmedThresholdApplicability[] = [];
  private ThresholdRules: ThresholdRule[] = [];
  private ThresholdRule = INITIAL_THRESHOLD_RULE;
  private PurchaseBandsByAgency = new Map<string, EvidenceRow<BandRow>[]>();
  private PurchaseBands: EvidenceRow<BandRow>[] = [];
  private ThresholdBoundary = 0;
  private ThresholdBands: EvidenceRow<BandRow>[] = [];
  private ThresholdControl = INITIAL_BAND_ESTIMATE;
  private ThresholdControls: BandEstimate[] = [];
  private ThresholdBandsCanBeCompared = false;
  private AmountMassIsAboveExpectedBelowThreshold = false;
  private MethodStatesEvaluated = new Set<PackState>();
  private MethodCoverage: Record<PackState, MethodCoverage> = { KY: 'not-run', FL: 'not-run', WV: 'not-run' };
  private MethodCoverageDetail: Record<PackState, string> = { KY: '', FL: '', WV: '' };
  private EligibleAuditRows: PublishedAudit[] = [];
  private AuditPrograms: PublishedAudit[][] = [];
  private AuditProgramRows: PublishedAudit[] = [];
  private ReportedProgramStateCount = 0;
  private PriorAuditRowsByReference = new Map<string, PublishedAudit>();
  private AuditChains: AuditChain[] = [];
  private AuditChainRoot = INITIAL_AUDIT;
  private LastLinkedAudit = INITIAL_AUDIT;
  private LinkedPriorAudit = INITIAL_AUDIT;
  private PublishedAuditChain: PublishedAudit[] = [];
  private FindingIsRepeatedAcrossAuditYears = false;
  private RepeatedAuditFindingChains: AuditChain[][] = [];
  private RepeatedAuditFindingChain: AuditChain[] = [];
  private SelectedAuditChain = INITIAL_AUDIT_CHAIN;
  private CandidateAuditLinkKeys = new Set<string>();
  private PeerAuditChainLengths: number[] = [];
  private ContractVersionGroups: PublishedContract[][] = [];
  private ContractVersionGroup: PublishedContract[] = [];
  private CurrentContractVersions: PublishedContract[] = [];
  private KentuckyContractVersions: PublishedContract[] = [];
  private KentuckyContractCohorts: PublishedContract[][] = [];
  private KentuckyContractCohort: PublishedContract[] = [];
  private KentuckyCohortCount = 0;
  private KentuckyAuthorityCohortCount = 0;
  private KentuckyAmendedContractCount = 0;
  private KentuckyOtherAuthorityContractCount = 0;
  private KentuckyFiscalYear = 0;
  private KentuckyRegisterIsComplete = false;
  private KentuckyAuthorityIsComparable = false;
  private KentuckyCohortHasRenewalOrCompetitionCandidate = false;
  private WestVirginiaContractVersions: PublishedContract[] = [];
  private WestVirginiaDirectoryContractCount = 0;
  private WestVirginiaDirectoryIsComplete = false;
  private WestVirginiaSnapshotDate = '';
  private WestVirginiaAmendedContracts: PublishedContract[] = [];
  private WestVirginiaExpiringCount = 0;
  private WestVirginiaExpirationCountCanBePublished = false;
  private MeasuredRows: Measured[] = [];
  private CandidateRows: CandidateRow[] = [];
  private ClaimRows: LedgerRow[] = [];
  private GapRows: GapRow[] = [];
  CandidateCount = 0;
  GapCount = 0;
  SuppressedCount = 0;
  DetectedRowCount = 0;
  private ConfidenceGrade = 0;
  private LoadHistoryId = '';
  private MethodLoadHistoryIsOpen = false;
  private TransactionHandle: 'INITIAL' | 'OPEN' = 'INITIAL';
  DetectionErrors: string[] = [];
  constructor(client: Pick<pg.PoolClient, 'query'>,
    private readonly References: EfficiencyMethodReferences = EFFICIENCY_METHOD_REFERENCES) {
    this.Client = client;
  }

  async DetectPeerBenchmarkCandidates() {
    return this.RunCandidateDetection('E01', () => this.AnalyzePeerBenchmarkCandidates());
  }

  private async AnalyzePeerBenchmarkCandidates() {
    await this.ReadPeerBenchmarkInputs();
    this.IndexFunctionComparisonInputs();
    this.GroupFunctionYearCohorts();
    this.EstimateFunctionStaffingFromNeeds();
    this.CompareFunctionStaffingWithNeedAdjustedExpectation();
  }

  async DetectBaselineGrowthCandidates() {
    return this.RunCandidateDetection('E15', () => this.AnalyzeBaselineGrowthCandidates());
  }

  private async AnalyzeBaselineGrowthCandidates() {
    await this.ReadBaselineGrowthInputs();
    this.IndexFunctionComparisonInputs();
    this.GroupFunctionGrowthCohorts();
    this.MeasureBaselineGrowthVariants();
    this.CompareGrowthWithBaselineRange();
  }

  async DetectRepeatAuditFindingCandidates() {
    return this.RunCandidateDetection('E14', () => this.AnalyzeRepeatAuditFindingCandidates());
  }

  private async AnalyzeRepeatAuditFindingCandidates() {
    await this.ReadAuditInputs();
    this.GroupAuditPrograms();
    this.RecordStatewideAuditCoverageGaps();
    this.AssessRepeatAuditFindings();
    this.CollapseOverlappingAuditFindingChains();
  }

  async DetectYearEndSpendingCandidates() {
    return this.RunCandidateDetection('E05', () => this.AnalyzeYearEndSpendingCandidates());
  }

  private async AnalyzeYearEndSpendingCandidates() {
    await this.ReadLatestSpendingAggregate();
    this.ReadDiscretionaryClassReferences();
    this.GroupClassifiedMonthlySpending();
    this.MeasureSpendingBoundaryShares();
    this.MeasureSpendingHistoryAndPeers();
    this.CompareLastMonthWithHistoryAndPeers();
  }

  async DetectContractRenewalCandidates() {
    return this.RunCandidateDetection('E06', () => this.AnalyzeContractRenewalCandidates());
  }

  private async AnalyzeContractRenewalCandidates() {
    await this.ReadContractInputs();
    this.GroupContractVersionsById();
    this.SelectCurrentContractVersions();
    this.AssessKentuckyContractCohorts();
    this.RecordContractCohortGaps();
    this.AssessWestVirginiaDirectory();
  }

  async DetectThresholdBunchingCandidates() {
    return this.RunCandidateDetection('E07', () => this.AnalyzeThresholdBunchingCandidates());
  }

  private async AnalyzeThresholdBunchingCandidates() {
    await this.ReadPaymentBandInputs();
    this.ReadThresholdReferences();
    this.MatchThresholdAuthoritiesWithConfirmedApplicability();
    this.GroupPurchaseOrderBands();
    this.ComparePurchaseCountsAtThresholds();
  }

  // Execution boundary. The callback isolates one method and one checked-out
  // session. The shared transaction and recovery sequence serves all six actions.
  private async RunCandidateDetection(method: EfficiencyMethod, detect: () => Promise<void>) {
    if (this.MethodDetectionIsRunning) throw new Error('This candidate owner is already detecting a method.');
    this.MethodDetectionIsRunning = true;
    try {
      this.InitializeCandidateDetection();
      this.MethodCode = method;
      this.SelectMethodVersion();
      this.MethodRequestId = `efficiency-screen-${method}`;
      this.MethodDetection = detect;
      await this.DetectCandidatesWithRepresentativeLock();
    } finally {
      this.MethodDetectionIsRunning = false;
      this.MethodDetection = async () => {};
    }
  }

  private SelectMethodVersion() {
    this.MethodVersion = this.MethodCode === 'E15' ? growthMethodVersion : methodVersion;
  }

  private async DetectCandidatesWithRepresentativeLock() {
    // architecture-record: T1 A1 L1 R1 ADR-002
    await WithEfficiencyLoadHistoryLock(
      this.Client as pg.PoolClient, this.MethodRequestId, () => this.DetectAndPublishHeldMethodCandidates(),
    );
  }

  private async DetectAndPublishHeldMethodCandidates() {
    await this.OpenMethodLoadHistory();
    this.MarkMethodLoadHistoryOpen();
    try {
      await this.MethodDetection();
      await this.PublishMethodCandidates();
    } catch (error) {
      this.RecordMethodDetectionFailure();
      await this.RollBackCandidateTransaction();
      await this.FailMethodLoadHistory();
      throw error;
    }
  }

  private InitializeCandidateDetection() {
    this.MethodVersion = methodVersion;
    this.InputLoadIds = [];
    this.InputRows = emptyInputs();
    this.PeerRows = [];
    this.PopulationByStateYear = new Map();
    this.NeedByStateYearDriver = new Map();
    this.PricesByIndex = new Map();
    this.FunctionCohorts = [];
    this.FunctionCohort = [];
    this.FunctionYears = new Map();
    this.PeerHistorySeries = [];
    this.CurrentPeerCase = initialPeerCase;
    this.BaselinePeerCases = [];
    this.PeerPriceSeries = [];
    this.PeerSensitivityVariants = [];
    this.PeerComparisonCount = 0;
    this.PeerSpendingComparisonCount = 0;
    this.PackState = 'KY';
    this.FunctionStaffingIsAboveNeedAdjustedExpectation = false;
    this.GrowthIsAboveBaselineRange = false;
    this.PeerStatePosition = WITHHELD;
    this.CohortEvidence = [];
    this.BaselineRows = [];
    this.BaselineCohorts = [];
    this.CurrentBaselineCohort = initialBaselineCohort;
    this.ComparableGrowthYears = [];
    this.PrimaryGrowthBaselineYear = 0;
    this.EarlierGrowthBaselineYear = 0;
    this.LaterGrowthBaselineYear = 0;
    this.BaselineYears = [];
    this.CurrentFunctionYear = 0;
    this.BaselinePriceSeries = [];
    this.BaselineComparisons = [];
    this.DisplayedBaselineComparisons = [];
    this.FunctionSeriesCrossesKnownCensusBreak = false;
    this.SelectedGrowthScopeKeys = new Set();
    this.CandidateWriteCounts = { candidates: 0, claims: 0, gaps: 0 };
    this.BaselinePeerInputRows = [];
    this.ExpectedValues = [];
    this.Residuals = [];
    this.SensitivityRange = [];
    this.ClassifiedSpendingGroups = [];
    this.SpendingMonths = [];
    this.FinalSpendingMonth = [];
    this.PlaceboSpendingMonth = [];
    this.FiscalAnnualAmount = 0;
    this.FiscalAnnualPaymentCount = 0;
    this.LastWeekAmount = 0;
    this.LastMonthShareCanBeCompared = false;
    this.AnnualTimingRows = [];
    this.TimingComparisons = [];
    this.TimingComparisonWindows = [];
    this.TimingWindow = [];
    this.LastMonthShareIsAboveOwnHistoryAndPeers = false;
    this.DiscretionaryClasses = [];
    this.ThresholdAuthorities = [];
    this.ConfirmedThresholdApplicability = [];
    this.ThresholdRules = [];
    this.ThresholdRule = INITIAL_THRESHOLD_RULE;
    this.PurchaseBandsByAgency = new Map();
    this.PurchaseBands = [];
    this.ThresholdBoundary = 0;
    this.ThresholdBands = [];
    this.ThresholdControl = INITIAL_BAND_ESTIMATE;
    this.ThresholdControls = [];
    this.ThresholdBandsCanBeCompared = false;
    this.AmountMassIsAboveExpectedBelowThreshold = false;
    this.MethodStatesEvaluated = new Set();
    this.MethodCoverage = { KY: 'not-run', FL: 'not-run', WV: 'not-run' };
    this.MethodCoverageDetail = { KY: '', FL: '', WV: '' };
    this.InitializeAuditDetection();
    this.InitializeContractDetection();
    this.MeasuredRows = [];
    this.CandidateRows = [];
    this.ClaimRows = [];
    this.GapRows = [];
    this.CandidateCount = 0;
    this.GapCount = 0;
    this.SuppressedCount = 0;
    this.DetectedRowCount = 0;
    this.ConfidenceGrade = 0;
    this.LoadHistoryId = newId(`efficiency-screen-${new Date().toISOString()}`);
    this.TransactionHandle = 'INITIAL';
    this.MethodLoadHistoryIsOpen = false;
    this.DetectionErrors = [];
  }

  private async ReadPeerBenchmarkInputs() {
    if (this.MethodCode !== 'E01') return;
    this.InputRows = await readEfficiencyCandidateInputs(this.Client, ['functions', 'population', 'needs', 'prices']);
  }

  private async ReadBaselineGrowthInputs() {
    if (this.MethodCode !== 'E15') return;
    this.InputRows = await readEfficiencyCandidateInputs(this.Client, ['functions', 'population', 'prices']);
  }

  private async ReadAuditInputs() {
    if (this.MethodCode !== 'E14') return;
    this.InputRows = await readEfficiencyCandidateInputs(this.Client, ['audits']);
  }

  private async ReadLatestSpendingAggregate() {
    if (this.MethodCode !== 'E05') return;
    // Billing agency and its within-state comparison agencies come from one
    // reconciled snapshot. Use the same held copy for the placebo boundary.
    this.InputRows = await readEfficiencyCandidateInputs(this.Client, ['spending']);
  }

  private async ReadContractInputs() {
    if (this.MethodCode !== 'E06') return;
    this.InputRows = await readEfficiencyCandidateInputs(this.Client, ['contracts']);
  }

  private async ReadPaymentBandInputs() {
    if (this.MethodCode !== 'E07') return;
    this.InputRows = await readEfficiencyCandidateInputs(this.Client, ['bands']);
  }

  private IndexFunctionComparisonInputs() {
    this.PopulationByStateYear = new Map(this.InputRows.population.map(row => [`${row.state}/${row.year}`, row]));
    this.NeedByStateYearDriver = new Map(this.InputRows.needs.map(row => [`${row.state}/${row.year}/${row.driverCode}`, row]));
    this.PricesByIndex = groupRows(this.InputRows.prices, row => row.indexCode);
  }

  private GroupFunctionYearCohorts() {
    this.FunctionCohorts = [...groupRows(this.InputRows.functions.filter(row =>
      states.has(row.state) && publicCode.test(row.functionCode) &&
      (row.measure === 'expenditure' || (row.measure === 'fte' && row.year !== 2021))),
    row => `${row.functionCode}/${row.measure}/${row.year}`).values()];
  }

  private GroupFunctionGrowthCohorts() {
    this.FunctionCohorts = [...groupRows(this.InputRows.functions.filter(row =>
      publicCode.test(row.functionCode) && states.has(row.state) &&
      !stateFinanceExpenditureTotals.has(row.functionCode) &&
      (row.measure === 'expenditure' || (row.measure === 'fte' && row.year !== 2021))),
    row => `${row.functionCode}/${row.measure}`).values()];
  }

  private EstimateFunctionStaffingFromNeeds() {
    for (this.FunctionCohort of this.FunctionCohorts) {
      if (this.FunctionCohort.length !== states.size ||
        new Set(this.FunctionCohort.map(row => row.state)).size !== states.size) continue;
      this.StageFunctionPeerCase();
      this.PredictExpectedFunctionStaffing();
    }
  }

  private StageFunctionPeerCase() {
    this.CurrentPeerCase = {
      functionCode: this.FunctionCohort[0].functionCode,
      year: this.FunctionCohort[0].year,
      measure: this.FunctionCohort[0].measure,
      predictions: [],
      // Callback state is scoped independently to each projected peer row.
      peers: this.FunctionCohort.flatMap(row => {
        const population = this.PopulationByStateYear.get(`${row.state}/${row.year}`);
        const drivers = needDrivers.flatMap(code => this.NeedByStateYearDriver.get(`${row.state}/${row.year}/${code}`) ?? []);
        if (!population || drivers.length !== needDrivers.length ||
          (row.measure === 'fte' ? row.amount < minimumGroup : row.amount <= 0)) return [];
        return [{
          state: row.state, amount: row.amount,
          perResident: row.amount / population.population * (row.measure === 'fte' ? 10_000 : 1),
          predictors: [Math.log(population.population), ...drivers.map(driver => driver.value)],
          provenance: [row.evidence, population.evidence, ...drivers.map(driver => driver.evidence)],
        }];
      }),
    };
  }

  private PredictExpectedFunctionStaffing() {
    if (this.CurrentPeerCase.peers.length !== states.size) return;
    try {
      this.CurrentPeerCase.predictions = predictLeaveOneOut(this.CurrentPeerCase.peers.map(peer =>
        ({ predictors: peer.predictors, response: peer.perResident })));
      this.PeerRows.push(this.CurrentPeerCase);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }

  private CompareFunctionStaffingWithNeedAdjustedExpectation() {
    this.PeerHistorySeries = [...groupRows(this.PeerRows, row => `${row.functionCode}/${row.measure}`).values()]
      .map(series => series.sort((left, right) => right.year - left.year));
    for (const series of this.PeerHistorySeries) {
      [this.CurrentPeerCase] = series;
      this.BaselinePeerCases = series.slice(1, 4);
      this.SelectPeerPriceSeries();
      if (this.BaselinePeerCases.length < 3 || this.PeerPriceSeries.length < 2) continue;
      this.PeerComparisonCount += 1;
      if (this.CurrentPeerCase.measure === 'expenditure') this.PeerSpendingComparisonCount += 1;
      this.Residuals = this.CurrentPeerCase.peers.map((row, index) =>
        row.perResident - this.CurrentPeerCase.predictions[index].expected);
      for (this.PackState of packStates) {
        this.SelectPeerStatePosition();
        if (this.PeerStatePosition === WITHHELD) continue;
        this.MethodStatesEvaluated.add(this.PackState);
        this.MeasurePeerSensitivityVariants();
        this.IsFunctionStaffingAboveNeedAdjustedExpectation();
        this.StagePeerBenchmarkCandidate();
      }
    }
    if (this.PeerComparisonCount === 0) {
      this.GapRows.push(...packStates.map(state => makeGap(state, 'need-model-inputs',
        'A comparable 50-state function series, need drivers and historical comparison years were unavailable.',
        'Reconcile Census state-function and population data, 50-state land, age and poverty measures, and two price series for four comparable years.')));
    }
  }

  private SelectPeerPriceSeries() {
    this.PeerPriceSeries = [...this.PricesByIndex.values()].filter(index =>
      [this.CurrentPeerCase, ...this.BaselinePeerCases].every(cohort =>
        index.filter(row => row.year === cohort.year).length === 1));
  }

  private SelectPeerStatePosition() {
    this.PeerStatePosition = [...this.CurrentPeerCase.peers.entries()]
      .find(([, row]) => row.state === this.PackState)?.[0] ?? WITHHELD;
  }

  private MeasurePeerSensitivityVariants() {
    if (this.PeerStatePosition === WITHHELD) return;
    this.CohortEvidence = [this.CurrentPeerCase, ...this.BaselinePeerCases]
      .flatMap(cohort => cohort.peers.flatMap(row => row.provenance));
    this.PeerSensitivityVariants = this.BaselinePeerCases.flatMap(base => this.PeerPriceSeries.flatMap(prices => {
      // Each projection has its own base and price scenario.
      const prior = base.predictions.find((_, index) => base.peers[index].state === this.PackState);
      if (prior === undefined) return [];
      const basePrice = prices.find(row => row.year === base.year)!;
      const currentPrice = prices.find(row => row.year === this.CurrentPeerCase.year)!;
      const priceFactor = this.CurrentPeerCase.measure === 'fte' ? 1 : currentPrice.indexValue / basePrice.indexValue;
      this.CohortEvidence.push(basePrice.evidence, currentPrice.evidence);
      return [0, baselineBuffer].map(buffer => ({
        baseYear: base.year, indexCode: currentPrice.indexCode, buffer,
        basePrice: basePrice.indexValue, currentPrice: currentPrice.indexValue,
        baseLow: prior.low, baseHigh: prior.high,
        projectedLow: prior.low * priceFactor * (1 + buffer),
        projectedHigh: prior.high * priceFactor * (1 + buffer),
      }));
    }));
    this.ExpectedValues = [this.CurrentPeerCase.predictions[this.PeerStatePosition].expected,
      ...this.PeerSensitivityVariants.map(row => (row.projectedLow + row.projectedHigh) / 2)];
    this.SensitivityRange = [
      Math.max(0, Math.min(this.CurrentPeerCase.predictions[this.PeerStatePosition].low,
        ...this.PeerSensitivityVariants.map(row => row.projectedLow))),
      Math.max(this.CurrentPeerCase.predictions[this.PeerStatePosition].high,
        ...this.PeerSensitivityVariants.map(row => row.projectedHigh)),
    ];
  }

  private IsFunctionStaffingAboveNeedAdjustedExpectation() {
    this.FunctionStaffingIsAboveNeedAdjustedExpectation = this.PeerStatePosition !== WITHHELD &&
      this.PeerSensitivityVariants.length === this.BaselinePeerCases.length * this.PeerPriceSeries.length * 2 &&
      this.ExpectedValues.every(value => value >= 0) &&
      this.CurrentPeerCase.peers[this.PeerStatePosition].perResident > this.SensitivityRange[1] &&
      this.Residuals[this.PeerStatePosition] >
        median(this.Residuals.filter((_, position) => position !== this.PeerStatePosition));
  }

  private StagePeerBenchmarkCandidate() {
    if (!this.FunctionStaffingIsAboveNeedAdjustedExpectation || this.PeerStatePosition === WITHHELD) return;
    // Capture indexes by value for the two independent rank calculations.
    const statePosition = this.PeerStatePosition;
    // November 23 pack review: the WV public-building operations model fits poorly
    // and its 95% lower bound crosses zero. Hold this benchmark until re-specified.
    if (this.PackState === 'WV' && this.CurrentPeerCase.functionCode === 'SF0324') return;
    this.MeasuredRows.push({
      state: this.PackState, subjectKey: `${this.CurrentPeerCase.functionCode}/${this.CurrentPeerCase.measure}`,
      period: String(this.CurrentPeerCase.year), groupCount: this.CurrentPeerCase.peers.length,
      evidence: this.CohortEvidence, valueBasis: this.CurrentPeerCase.measure === 'fte' ? 'State FTE' : 'Published expenditure',
      identifiers: [this.CurrentPeerCase.functionCode],
      citationUris: this.PackState === 'WV' && ['SF0281', 'SF0282'].includes(this.CurrentPeerCase.functionCode)
        ? [wvHighwaysSource] : [],
      figures: {
        functionCode: this.CurrentPeerCase.functionCode, measure: this.CurrentPeerCase.measure,
        year: this.CurrentPeerCase.year, actual: this.CurrentPeerCase.peers[this.PeerStatePosition].perResident,
        expectedLow: this.SensitivityRange[0], expectedHigh: this.SensitivityRange[1],
        rawRank: 1 + this.CurrentPeerCase.peers.filter(other =>
          other.perResident > this.CurrentPeerCase.peers[statePosition].perResident).length,
        adjustedRank: 1 + this.Residuals.filter(other => other > this.Residuals[statePosition]).length,
      },
      inputs: {
        predictors: ['log population', ...needDrivers], variants: this.PeerSensitivityVariants,
        peerRows: [this.CurrentPeerCase, ...this.BaselinePeerCases].map(cohort => ({
          year: cohort.year, rows: cohort.peers.map(({ state, amount, perResident, predictors }) =>
            ({ state, amount, perResident, predictors })),
        })),
      },
      range: this.SensitivityRange,
      limits: ['State and local division of duties and inconsistent functional classification can shift comparisons.',
        'Ranges cover the held-out state’s prediction interval and the variation across historical bases and buffers.',
        'The national price series does not differentiate price levels between states.',
        ...(this.PackState === 'WV' && ['SF0281', 'SF0282'].includes(this.CurrentPeerCase.functionCode)
          ? ['West Virginia maintains nearly all public road miles through its state government. Peers may assign more road costs to local governments.']
          : [])],
    });
  }

  private MeasureBaselineGrowthVariants() {
    for (this.FunctionCohort of this.FunctionCohorts) {
      this.IndexComparableGrowthYears();
      this.SelectGrowthBaselineYears();
      this.DoesFunctionSeriesCrossKnownCensusBreak();
      if (this.FunctionSeriesCrossesKnownCensusBreak) continue;
      if (this.BaselineYears.length < 3 || this.BaselinePriceSeries.length < 2) continue;
      this.MeasureGrowthForBaselineYears();
      if (this.BaselineRows.length !== states.size * this.BaselineYears.length * this.BaselinePriceSeries.length * 2) continue;
      this.BaselineCohorts.push({
        exemplar: this.FunctionCohort[0], latestYear: this.CurrentFunctionYear,
        primaryYear: this.PrimaryGrowthBaselineYear, baselineYears: this.BaselineYears,
        evidence: this.CohortEvidence, variants: this.BaselineRows,
      });
    }
  }

  private IndexComparableGrowthYears() {
    this.FunctionYears = groupRows(this.FunctionCohort, row => String(row.year));
    this.CurrentFunctionYear = Math.max(...this.FunctionCohort.map(row => row.year));
    this.ComparableGrowthYears = [...this.FunctionYears.values()]
      .filter(rows => rows.length === states.size && new Set(rows.map(row => row.state)).size === states.size &&
        rows.every(row => (row.measure === 'fte' ? row.amount >= minimumGroup : row.amount > 0) &&
          (this.PopulationByStateYear.get(`${row.state}/${row.year}`)?.population ?? 0) > 0) &&
        [...this.PricesByIndex.values()].filter(index =>
          index.filter(row => row.year === rows[0].year && row.indexValue > 0).length === 1).length >= 2)
      .map(rows => rows[0].year)
      .sort((left, right) => left - right);
  }

  private SelectGrowthBaselineYears() {
    this.PrimaryGrowthBaselineYear = this.CurrentFunctionYear - growthBaselineWindow.primaryLag;
    this.EarlierGrowthBaselineYear = this.ComparableGrowthYears.find(year =>
      year >= this.CurrentFunctionYear - growthBaselineWindow.earliestLag &&
      year <= this.PrimaryGrowthBaselineYear - growthBaselineWindow.minimumControlSeparation) ?? 0;
    this.LaterGrowthBaselineYear = this.ComparableGrowthYears.filter(year =>
      year <= this.CurrentFunctionYear - growthBaselineWindow.latestLag &&
      year >= this.PrimaryGrowthBaselineYear + growthBaselineWindow.minimumControlSeparation).at(-1) ?? 0;
    this.BaselineYears = [];
    this.BaselinePriceSeries = [];
    if (!this.ComparableGrowthYears.includes(this.CurrentFunctionYear) ||
      !this.ComparableGrowthYears.includes(this.PrimaryGrowthBaselineYear) ||
      !this.EarlierGrowthBaselineYear || !this.LaterGrowthBaselineYear) return;
    this.BaselineYears = [...new Set([
      this.EarlierGrowthBaselineYear, this.PrimaryGrowthBaselineYear,
      ...[this.PrimaryGrowthBaselineYear + 1, this.PrimaryGrowthBaselineYear + 2]
        .filter(year => this.ComparableGrowthYears.includes(year)),
      this.LaterGrowthBaselineYear,
    ])];
    this.BaselinePriceSeries = [...this.PricesByIndex].filter(([, index]) =>
      [this.CurrentFunctionYear, ...this.BaselineYears].every(year =>
        index.filter(row => row.year === year && row.indexValue > 0).length === 1));
  }

  private DoesFunctionSeriesCrossKnownCensusBreak() {
    // Reviewed against the Census GS00STATEFIN01 2021 and 2022 series.
    this.FunctionSeriesCrossesKnownCensusBreak = censusSeriesBreaks.some(breakPoint =>
      this.FunctionCohort[0].functionCode === breakPoint.code &&
      this.BaselineYears.some(year => year < breakPoint.firstYearAfterBreak) &&
      this.CurrentFunctionYear >= breakPoint.firstYearAfterBreak);
  }

  private MeasureGrowthForBaselineYears() {
    this.CohortEvidence = [];
    this.BaselineRows = (this.FunctionYears.get(String(this.CurrentFunctionYear)) ?? []).flatMap(current => {
      const currentPopulation = this.PopulationByStateYear.get(`${current.state}/${this.CurrentFunctionYear}`);
      if (!currentPopulation || (current.measure === 'fte' ? current.amount < minimumGroup : current.amount <= 0)) return [];
      this.CohortEvidence.push(current.evidence, currentPopulation.evidence);
      return this.BaselineYears.flatMap(baseYear => {
        const base = this.FunctionYears.get(String(baseYear))!.find(row => row.state === current.state)!;
        const basePopulation = this.PopulationByStateYear.get(`${current.state}/${baseYear}`);
        if (!basePopulation || (base.measure === 'fte' ? base.amount < minimumGroup : base.amount <= 0)) return [];
        this.CohortEvidence.push(base.evidence, basePopulation.evidence);
        return this.BaselinePriceSeries.flatMap(([priceIndex, index]) => {
          const baseIndex = index.find(row => row.year === baseYear)!;
          const currentIndex = index.find(row => row.year === this.CurrentFunctionYear)!;
          const basePrice = current.measure === 'fte' ? 1 : baseIndex.indexValue;
          const price = current.measure === 'fte' ? 1 : currentIndex.indexValue;
          this.CohortEvidence.push(baseIndex.evidence, currentIndex.evidence);
          return [0, baselineBuffer].map(buffer => ({
            state: current.state, baseYear, priceIndex, buffer, basePopulation: basePopulation.population,
            population: currentPopulation.population, basePrice, price, inputAmount: base.amount,
            currentAmount: current.amount, result: measureIndexedGrowth({
              base: base.amount, current: current.amount, basePopulation: basePopulation.population,
              population: currentPopulation.population, basePrice, price, buffer,
            }),
          }));
        });
      });
    });
  }

  private CompareGrowthWithBaselineRange() {
    // A confirmed direct-expenditure total represents the function before
    // its nested current-operations line is considered for the same state.
    this.BaselineCohorts.sort((left, right) =>
      Number(censusExpenditureFamilyByCode.has(left.exemplar.functionCode)) -
      Number(censusExpenditureFamilyByCode.has(right.exemplar.functionCode)));
    for (this.CurrentBaselineCohort of this.BaselineCohorts) {
      this.ProjectBaselinePeerInputs();
      for (this.PackState of packStates) {
        this.MethodStatesEvaluated.add(this.PackState);
        this.MeasureStateGrowthAgainstPeerScenarios();
        this.IsGrowthAboveBaselineRange();
        this.StageBaselineGrowthCandidate();
      }
    }
    if (this.BaselineCohorts.length === 0) {
      this.GapRows.push(...packStates.map(state => makeGap(state, 'growth-baseline-inputs',
        'The overlapping 50-state inputs were unavailable for the primary base and separated earlier and later controls.',
        'Reconcile state-function, population, and two annual price series for the endpoint, ten-year primary base, and complete earlier and later controls.')));
    }
    this.GapRows.push(...packStates.map(state => makeGap(state, 'agency-growth-coverage',
      'Comparable agency spending series and an agency peer definition were unavailable.',
      'Reconcile complete agency payment history and confirm comparable agency types, funding scopes and reporting breaks.')));
  }

  private ProjectBaselinePeerInputs() {
    // Price and buffer inputs are common across states and already appear in
    // each selected state's scenario. Retain each peer's raw observations
    // once, so any peer residual can be reproduced from the ledger itself.
    this.BaselinePeerInputRows = [...groupRows(this.CurrentBaselineCohort.variants, row => row.state).values()]
      .sort((left, right) => left[0].state.localeCompare(right[0].state))
      .map(rows => ({
        state: rows[0].state, currentAmount: rows[0].currentAmount, population: rows[0].population,
        baseYears: [...groupRows(rows, row => String(row.baseYear)).values()].map(([variant]) => ({
          year: variant.baseYear, amount: variant.inputAmount, population: variant.basePopulation,
        })),
      }));
  }

  private MeasureStateGrowthAgainstPeerScenarios() {
    this.BaselineComparisons = [...groupRows(this.CurrentBaselineCohort.variants,
      row => `${row.baseYear}/${row.priceIndex}/${row.buffer}`).values()].map(scenario => ({
      variant: scenario.find(row => row.state === this.PackState)!,
      peerMedian: median(scenario.filter(row => row.state !== this.PackState).map(row => row.result.residualPercentPoints)),
    }));
    this.DisplayedBaselineComparisons = this.BaselineComparisons.filter(({ variant }) =>
      variant.baseYear === this.CurrentBaselineCohort.primaryYear);
    this.ExpectedValues = this.DisplayedBaselineComparisons.map(({ variant }) => variant.result.baselinePercent);
    this.Residuals = this.BaselineComparisons.map(({ variant }) => variant.result.residualPercentPoints);
    this.SensitivityRange = [Math.min(...this.Residuals), Math.max(...this.Residuals)];
  }

  private IsGrowthAboveBaselineRange() {
    this.GrowthIsAboveBaselineRange = !this.SelectedGrowthScopeKeys.has(this.GrowthScopeKey) &&
      this.BaselineComparisons.every(({ variant, peerMedian }) =>
      variant.result.residualPercentPoints > Math.max(0, peerMedian));
  }

  private get GrowthScopeKey() {
    return [this.PackState, this.CurrentBaselineCohort.exemplar.measure,
      censusExpenditureFamilyByCode.get(this.CurrentBaselineCohort.exemplar.functionCode) ??
        this.CurrentBaselineCohort.exemplar.functionCode].join('/');
  }

  private StageBaselineGrowthCandidate() {
    if (!this.GrowthIsAboveBaselineRange) return;
    this.SelectedGrowthScopeKeys.add(this.GrowthScopeKey);
    this.MeasuredRows.push({
      state: this.PackState,
      subjectKey: `${this.CurrentBaselineCohort.exemplar.functionCode}/${this.CurrentBaselineCohort.exemplar.measure}`,
      period: `${this.CurrentBaselineCohort.primaryYear}–${this.CurrentBaselineCohort.latestYear}`,
      groupCount: states.size, evidence: this.CurrentBaselineCohort.evidence,
      valueBasis: this.CurrentBaselineCohort.exemplar.measure === 'fte' ? 'State FTE' : 'Published expenditure',
      identifiers: [this.CurrentBaselineCohort.exemplar.functionCode],
      figures: {
        functionCode: this.CurrentBaselineCohort.exemplar.functionCode, measure: this.CurrentBaselineCohort.exemplar.measure,
        baseYear: this.CurrentBaselineCohort.primaryYear, year: this.CurrentBaselineCohort.latestYear,
        growthPercent: this.DisplayedBaselineComparisons[0].variant.result.growthPercent,
        baselineBufferPercent: baselineBuffer * 100,
        baselineLow: Math.min(...this.ExpectedValues), baselineHigh: Math.max(...this.ExpectedValues),
        residualLow: this.SensitivityRange[0], residualHigh: this.SensitivityRange[1],
      },
      inputs: {
        primaryBaseYear: this.CurrentBaselineCohort.primaryYear,
        sensitivityBaseYears: this.CurrentBaselineCohort.baselineYears,
        comparisons: this.BaselineComparisons, peerInputs: this.BaselinePeerInputRows,
      },
      range: this.SensitivityRange,
      limits: [`The growth figure and displayed baseline range use the same primary base year. Sensitivity checks ${this.CurrentBaselineCohort.baselineYears.join(', ')} with two price series and a zero to 5% service-cost allowance.`,
        'Medicaid expansion, university hospital revenue, federal relief in 2021–22, mandates and changes in reporting can affect these comparisons.',
        ...(this.CurrentBaselineCohort.exemplar.measure === 'fte'
          ? ['The FTE baseline varies population and buffer. Prices do not change physical staffing counts.'] : [])],
    });
  }

  private InitializeAuditDetection() {
    this.EligibleAuditRows = [];
    this.AuditPrograms = [];
    this.AuditProgramRows = [];
    this.ReportedProgramStateCount = 0;
    this.PriorAuditRowsByReference = new Map();
    this.AuditChains = [];
    this.AuditChainRoot = INITIAL_AUDIT;
    this.LastLinkedAudit = INITIAL_AUDIT;
    this.LinkedPriorAudit = INITIAL_AUDIT;
    this.PublishedAuditChain = [];
    this.FindingIsRepeatedAcrossAuditYears = false;
    this.RepeatedAuditFindingChains = [];
    this.RepeatedAuditFindingChain = [];
    this.SelectedAuditChain = INITIAL_AUDIT_CHAIN;
    this.CandidateAuditLinkKeys = new Set();
    this.PeerAuditChainLengths = [];
  }

  private GroupAuditPrograms() {
    this.EligibleAuditRows = this.InputRows.audits.filter(row => states.has(row.state) &&
      /^\d{2}\.\d{3}[A-Z]?$/.test(row.aln) && /^\d{9}$/.test(row.ein) && /^\d{4}-\d{3,}$/.test(row.ref));
    this.AuditPrograms = [...groupRows(this.EligibleAuditRows, row => row.aln).values()];
  }

  private RecordStatewideAuditCoverageGaps() {
    for (this.PackState of packStates) {
      if (this.EligibleAuditRows.some(row => row.state === this.PackState)) this.MethodStatesEvaluated.add(this.PackState);
      if (!this.EligibleAuditRows.some(row => row.state === this.PackState)) {
        this.GapRows.push(makeGap(this.PackState, 'statewide-audit-input',
          'No reconciled statewide single-audit records were available.',
          'Load Federal Audit Clearinghouse bulk statewide audit records and match their published prior references.'));
      }
    }
  }

  private AssessRepeatAuditFindings() {
    for (this.AuditProgramRows of this.AuditPrograms) {
      this.IndexPublishedAuditReferences();
      this.TracePublishedAuditChains();
      this.GroupRepeatedAuditFindingChains();
      this.StageRepeatAuditComparisonCandidates();
    }
  }

  private IndexPublishedAuditReferences() {
    this.ReportedProgramStateCount = new Set(this.AuditProgramRows.map(row => row.state)).size;
    this.PriorAuditRowsByReference = new Map(this.AuditProgramRows.map(row =>
      [`${row.state}/${row.ein}/${row.year}/${row.ref}`, row]));
  }

  private TracePublishedAuditChains() {
    this.AuditChains = [];
    for (this.AuditChainRoot of this.AuditProgramRows) {
      this.LastLinkedAudit = this.AuditChainRoot;
      this.PublishedAuditChain = [this.AuditChainRoot];
      while (this.LastLinkedAudit.repeated) {
        this.SelectLinkedPriorAudit();
        if (this.LinkedPriorAudit.ref === '') break;
        this.PublishedAuditChain.push(this.LinkedPriorAudit);
        this.LastLinkedAudit = this.LinkedPriorAudit;
      }
      this.AuditChains.push({ row: this.AuditChainRoot, chain: this.PublishedAuditChain });
    }
  }

  private SelectLinkedPriorAudit() {
    this.LinkedPriorAudit = this.PriorAuditRowsByReference.get(
      `${this.AuditChainRoot.state}/${this.AuditChainRoot.ein}/${this.LastLinkedAudit.year - 1}/${this.LastLinkedAudit.priorRef}`,
    ) ?? INITIAL_AUDIT;
  }

  private GroupRepeatedAuditFindingChains() {
    this.RepeatedAuditFindingChains = [...groupRows(
      this.AuditChains.filter(item => item.chain.length > 1 && isPackState(item.row.state)),
      ({ row, chain }) => `${row.state}/${row.ein}/${chain.at(-1)!.ref}`,
    ).values()];
  }

  private StageRepeatAuditComparisonCandidates() {
    if (this.ReportedProgramStateCount < minimumGroup) {
      this.SuppressedCount += this.RepeatedAuditFindingChains.reduce((count, chains) => count + chains.length, 0);
      return;
    }
    for (this.RepeatedAuditFindingChain of this.RepeatedAuditFindingChains) {
      this.SelectLatestAuditChain();
      this.MeasurePeerAuditChainLengths();
      this.IsFindingRepeatedAcrossAuditYears();
      if (this.FindingIsRepeatedAcrossAuditYears) this.StageRepeatAuditCandidate();
      else this.SuppressedCount += 1;
    }
  }

  private SelectLatestAuditChain() {
    this.SelectedAuditChain = this.RepeatedAuditFindingChain.sort(
      (left, right) => right.row.year - left.row.year ||
        right.chain.length - left.chain.length || left.row.ref.localeCompare(right.row.ref),
    )[0];
  }

  private MeasurePeerAuditChainLengths() {
    this.PeerAuditChainLengths = [...groupRows(this.AuditChains.filter(item =>
      item.row.state !== this.SelectedAuditChain.row.state && item.row.year === this.SelectedAuditChain.row.year),
    item => item.row.state).values()].map(runs => Math.max(...runs.map(run => run.chain.length)));
  }

  private IsFindingRepeatedAcrossAuditYears() {
    this.FindingIsRepeatedAcrossAuditYears = this.SelectedAuditChain.chain.length > 1 &&
      this.PeerAuditChainLengths.length >= minimumGroup - 1;
  }

  private StageRepeatAuditCandidate() {
    this.MeasuredRows.push({
      state: this.SelectedAuditChain.row.state as PackState,
      subjectKey: `${this.SelectedAuditChain.row.aln}/${this.SelectedAuditChain.chain.at(-1)!.ref}`,
      period: String(this.SelectedAuditChain.row.year), groupCount: this.PeerAuditChainLengths.length + 1,
      evidence: [...this.SelectedAuditChain.chain, ...this.AuditProgramRows.filter(audit =>
        audit.state !== this.SelectedAuditChain.row.state && audit.year <= this.SelectedAuditChain.row.year)]
        .map(item => item.evidence),
      valueBasis: 'Published audit records',
      auditLinkKeys: this.SelectedAuditChain.chain.map(item => `${item.state}/${item.ein}/${item.ref}`),
      citationUris: [
        ...this.SelectedAuditChain.chain.filter(item => facReportCode.test(item.reportId))
          .map(item => facReportUrl + item.reportId),
        ...(Object.hasOwn(EFFICIENCY_AUDIT_CLUSTER_NAMES, this.SelectedAuditChain.row.aln) ? [facOmbSupplement] : []),
      ],
      identifiers: this.SelectedAuditChain.chain.map(item =>
        facReportCode.test(item.reportId) ? `${item.reportId}/${item.ref}` : item.ref),
      figures: {
        aln: this.SelectedAuditChain.row.aln, year: this.SelectedAuditChain.row.year,
        clusterName: EFFICIENCY_AUDIT_CLUSTER_NAMES[this.SelectedAuditChain.row.aln] ??
          `federal program ${this.SelectedAuditChain.row.aln}`,
        consecutiveYears: this.SelectedAuditChain.chain.length,
      },
      inputs: {
        linkedReferences: this.SelectedAuditChain.chain.map(item => ({
          year: item.year, auditRef: item.ref, priorRef: item.priorRef,
          ...(item.requirementCode ? { requirementCode: item.requirementCode } : {}),
        })),
        peerStatesCompared: this.PeerAuditChainLengths.length,
        peerMedianConsecutiveYears: median(this.PeerAuditChainLengths),
      },
      range: [],
      limits: ['Exact published links determine the displayed chains. Missing or conflicting references can shorten a chain.',
        'The comparison uses verified statewide filings with published findings for the same program and audit year.',
        'The comparison covers numeric Assistance Listing Numbers in the reconciled bulk files.'],
    });
  }

  private CollapseOverlappingAuditFindingChains() {
    // A finding may be assigned to more than one program. Prefer the latest
    // linked report and longest trace; prefer a governed cluster label on ties.
    this.MeasuredRows.sort((left, right) => right.period.localeCompare(left.period) ||
      Number(right.figures.consecutiveYears) - Number(left.figures.consecutiveYears) ||
      Number(Object.hasOwn(EFFICIENCY_AUDIT_CLUSTER_NAMES, String(right.figures.aln))) -
      Number(Object.hasOwn(EFFICIENCY_AUDIT_CLUSTER_NAMES, String(left.figures.aln))) ||
      left.subjectKey.localeCompare(right.subjectKey));
    this.CandidateAuditLinkKeys = new Set();
    this.MeasuredRows = this.MeasuredRows.filter(row => {
      const allLinks = row.auditLinkKeys ?? [];
      const overlaps = allLinks.some(key => this.CandidateAuditLinkKeys.has(key));
      for (const key of allLinks) this.CandidateAuditLinkKeys.add(key);
      return !overlaps;
    });
  }

  private ReadDiscretionaryClassReferences() {
    this.DiscretionaryClasses = this.References.discretionaryClasses;
  }

  private GroupClassifiedMonthlySpending() {
    this.ClassifiedSpendingGroups = [...groupRows(this.InputRows.spending.flatMap(row => {
      const classification = this.DiscretionaryClasses.find(reference =>
        reference.state === row.state && reference.objectClass === row.objectClass);
      return classification && publicCode.test(row.agencyCode) && publicCode.test(row.objectClass)
        ? [{ ...row, classification }] : [];
    }), row => `${row.state}/${row.agencyCode}/${row.objectClass}/${row.fiscalYear}`).values()];
  }

  private MeasureSpendingBoundaryShares() {
    for (this.SpendingMonths of this.ClassifiedSpendingGroups) {
      this.SelectSpendingBoundaryMonths();
      this.MeasureAnnualSpending();
      this.CanLastMonthShareBeCompared();
      this.RecordLastMonthShare();
    }
  }

  private SelectSpendingBoundaryMonths() {
    this.FinalSpendingMonth = this.SpendingMonths.filter(month => month.fiscalMonth === 12);
    this.PlaceboSpendingMonth = this.SpendingMonths.filter(month => month.fiscalMonth === 9);
  }

  private MeasureAnnualSpending() {
    this.FiscalAnnualAmount = this.SpendingMonths.reduce((sum, row) => sum + row.amount, 0);
    this.FiscalAnnualPaymentCount = this.SpendingMonths.reduce((sum, row) => sum + row.paymentCount, 0);
  }

  private CanLastMonthShareBeCompared() {
    this.LastMonthShareCanBeCompared = false;
    this.LastWeekAmount = 0;
    if (this.SpendingMonths.length !== 12 || new Set(this.SpendingMonths.map(row => row.fiscalMonth)).size !== 12 ||
      this.SpendingMonths.some(row => row.amount < 0 || row.paymentCount < minimumGroup || row.fiscalMonth < 1 || row.fiscalMonth > 12) ||
      this.FinalSpendingMonth.length !== 1 || this.PlaceboSpendingMonth.length !== 1 ||
      !(this.FiscalAnnualAmount > 0)) return;
    if (typeof this.FinalSpendingMonth[0].lastWeekCount !== 'number' ||
      typeof this.FinalSpendingMonth[0].lastWeekAmount !== 'number') return;
    this.LastWeekAmount = this.FinalSpendingMonth[0].lastWeekAmount;
    this.LastMonthShareCanBeCompared = this.LastWeekAmount >= 0 &&
      this.LastWeekAmount <= this.FinalSpendingMonth[0].amount &&
      hasSafeCount(this.FinalSpendingMonth[0].lastWeekCount, this.FinalSpendingMonth[0].paymentCount);
  }

  private RecordLastMonthShare() {
    if (!this.LastMonthShareCanBeCompared) return;
    this.AnnualTimingRows.push({
      state: this.FinalSpendingMonth[0].classification.state, agencyCode: this.FinalSpendingMonth[0].agencyCode,
      objectClass: this.FinalSpendingMonth[0].objectClass,
      fiscalYear: this.FinalSpendingMonth[0].fiscalYear, annualAmount: this.FiscalAnnualAmount,
      paymentCount: this.FiscalAnnualPaymentCount,
      lastMonthPercent: 100 * this.FinalSpendingMonth[0].amount / this.FiscalAnnualAmount,
      lastWeekPercent: 100 * this.LastWeekAmount / this.FiscalAnnualAmount,
      placeboPercent: 100 * this.PlaceboSpendingMonth[0].amount / this.FiscalAnnualAmount,
      evidence: this.SpendingMonths.map(row => row.evidence),
      classification: this.FinalSpendingMonth[0].classification,
      nonFinalMonthPercents: this.SpendingMonths.filter(row => row.fiscalMonth < 12)
        .sort((left, right) => left.fiscalMonth - right.fiscalMonth).map(row => 100 * row.amount / this.FiscalAnnualAmount),
    });
  }

  private MeasureSpendingHistoryAndPeers() {
    // Each read copy is scoped to independent agency/year calculations.
    const statePeers = groupRows(this.AnnualTimingRows, row => `${row.state}/${row.objectClass}/${row.fiscalYear}`);
    const agencyHistory = groupRows(this.AnnualTimingRows, row => `${row.state}/${row.agencyCode}/${row.objectClass}`);
    this.TimingComparisons = [...agencyHistory.values()].flatMap(history => {
      const latest = Math.max(...history.map(row => row.fiscalYear));
      const window = history.filter(row => row.fiscalYear >= latest - 4);
      if (window.length !== 5) return [];
      const ownMedianPercent = median(window.flatMap(row => row.nonFinalMonthPercents));
      return window.flatMap(row => {
        const peers = statePeers.get(`${row.state}/${row.objectClass}/${row.fiscalYear}`)!
          .filter(item => item.agencyCode !== row.agencyCode);
        if (peers.length < minimumGroup) return [];
        return [{ ...row, ownMedianPercent, peerMedianPercent: median(peers.map(item => item.lastMonthPercent)),
          peerCount: peers.length, observations: peers, lastMonthShareIsAboveOwnHistoryAndPeers: false }];
      });
    });
  }

  private CompareLastMonthWithHistoryAndPeers() {
    this.MeasureAnnualSpendingComparisons();
    this.GroupSpendingComparisonWindows();
    for (this.TimingWindow of this.TimingComparisonWindows) {
      this.IsLastMonthShareAboveOwnHistoryAndPeers();
      this.StageSpendingTimingCandidate();
    }
    this.RecordSpendingTimingGaps();
  }

  private MeasureAnnualSpendingComparisons() {
    for (const row of this.TimingComparisons) {
      row.lastMonthShareIsAboveOwnHistoryAndPeers =
        row.lastMonthPercent > Math.max(row.ownMedianPercent, row.peerMedianPercent, row.placeboPercent);
    }
  }

  private GroupSpendingComparisonWindows() {
    this.TimingComparisonWindows = [...groupRows(this.TimingComparisons,
      row => `${row.state}/${row.agencyCode}/${row.objectClass}`).values()]
      .map(series => series.sort((left, right) => right.fiscalYear - left.fiscalYear))
      .map(series => series.filter(row => row.fiscalYear >= series[0].fiscalYear - 4))
      .filter(window => window.length === 5);
  }

  private IsLastMonthShareAboveOwnHistoryAndPeers() {
    this.LastMonthShareIsAboveOwnHistoryAndPeers = this.TimingWindow[0].lastMonthShareIsAboveOwnHistoryAndPeers &&
      this.TimingWindow.filter(row => row.lastMonthShareIsAboveOwnHistoryAndPeers).length >= 3;
  }

  private StageSpendingTimingCandidate() {
    this.MethodStatesEvaluated.add(this.TimingWindow[0].state);
    if (!this.LastMonthShareIsAboveOwnHistoryAndPeers) return;
    this.MeasuredRows.push({
      state: this.TimingWindow[0].state,
      subjectKey: `${this.TimingWindow[0].agencyCode}/${this.TimingWindow[0].objectClass}`,
      period: `FY ${this.TimingWindow[0].fiscalYear}`, groupCount: this.TimingWindow[0].paymentCount,
      evidence: this.TimingWindow.flatMap(row => [...row.evidence, ...row.observations.flatMap(other => other.evidence)]),
      citationUris: [this.TimingWindow[0].classification.citation],
      valueBasis: 'Published payment amounts',
      identifiers: [this.TimingWindow[0].agencyCode, this.TimingWindow[0].objectClass],
      figures: {
        agencyCode: this.TimingWindow[0].agencyCode, objectClass: this.TimingWindow[0].objectClass,
        fiscalYear: this.TimingWindow[0].fiscalYear, lastMonthPercent: this.TimingWindow[0].lastMonthPercent,
        lastWeekPercent: this.TimingWindow[0].lastWeekPercent, peerMedianPercent: this.TimingWindow[0].peerMedianPercent,
      },
      inputs: {
        classification: this.TimingWindow[0].classification,
        comparisons: this.TimingWindow.map(({ fiscalYear, annualAmount, lastMonthPercent, lastWeekPercent, placeboPercent,
          nonFinalMonthPercents, ownMedianPercent, peerMedianPercent, peerCount, lastMonthShareIsAboveOwnHistoryAndPeers }) => ({
          fiscalYear, annualAmount, lastMonthPercent, lastWeekPercent, placeboPercent, nonFinalMonthPercents,
          ownMedianPercent, peerMedianPercent, peerCount, lastMonthShareIsAboveOwnHistoryAndPeers,
        })),
      },
      range: [],
      limits: ['Payment and service dates can differ from obligation dates.',
        'The five-year agency control is the median share for fiscal months 1 through 11. The placebo boundary is fiscal month 9.',
        'Grant, school and construction calendars can concentrate payments. The comparison uses only complete discretionary cells.'],
    });
  }

  private RecordSpendingTimingGaps() {
    this.GapRows.push(...packStates.filter(state => !this.MethodStatesEvaluated.has(state)).map(state =>
      makeGap(state, 'spending-timing-input',
        'A verified discretionary classification and sufficient complete monthly and weekly payment observations were unavailable.',
        'Confirm the date field and discretionary object codes, and reconcile five closed fiscal years and weekly counts.')));
  }

  private InitializeContractDetection() {
    this.ContractVersionGroups = [];
    this.ContractVersionGroup = [];
    this.CurrentContractVersions = [];
    this.KentuckyContractVersions = [];
    this.KentuckyContractCohorts = [];
    this.KentuckyContractCohort = [];
    this.KentuckyCohortCount = 0;
    this.KentuckyAuthorityCohortCount = 0;
    this.KentuckyAmendedContractCount = 0;
    this.KentuckyOtherAuthorityContractCount = 0;
    this.KentuckyFiscalYear = 0;
    this.KentuckyRegisterIsComplete = false;
    this.KentuckyAuthorityIsComparable = false;
    this.KentuckyCohortHasRenewalOrCompetitionCandidate = false;
    this.WestVirginiaContractVersions = [];
    this.WestVirginiaDirectoryContractCount = 0;
    this.WestVirginiaDirectoryIsComplete = false;
    this.WestVirginiaSnapshotDate = '';
    this.WestVirginiaAmendedContracts = [];
    this.WestVirginiaExpiringCount = 0;
    this.WestVirginiaExpirationCountCanBePublished = false;
  }

  private GroupContractVersionsById() {
    this.ContractVersionGroups = [...groupRows(this.InputRows.contracts.filter(row =>
      isPackState(row.state) && publicCode.test(row.contractId) && publicCode.test(row.version)),
    row => `${row.state}/${row.contractId}`).values()];
  }

  private SelectCurrentContractVersions() {
    for (this.ContractVersionGroup of this.ContractVersionGroups) {
      this.OrderContractVersions();
      this.RetainUnambiguousCurrentContractVersion();
    }
  }

  private OrderContractVersions() {
    this.ContractVersionGroup.sort((left, right) =>
      comparePublishedCount(left.renewalNumber, right.renewalNumber) ||
      comparePublishedCount(left.amendmentNumber, right.amendmentNumber) ||
      right.startDate.localeCompare(left.startDate));
  }

  private RetainUnambiguousCurrentContractVersion() {
    if (this.ContractVersionGroup.length > 1 &&
      this.ContractVersionGroup[0].renewalNumber === this.ContractVersionGroup[1].renewalNumber &&
      this.ContractVersionGroup[0].amendmentNumber === this.ContractVersionGroup[1].amendmentNumber &&
      this.ContractVersionGroup[0].startDate === this.ContractVersionGroup[1].startDate) return;
    this.CurrentContractVersions.push(this.ContractVersionGroup[0]);
  }

  private AssessKentuckyContractCohorts() {
    this.SelectKentuckyContractVersions();
    this.IsKentuckyRegisterComplete();
    this.GroupKentuckyContractsByAgencyAndFiscalYear();
    for (this.KentuckyContractCohort of this.KentuckyContractCohorts) {
      this.IsKentuckyAuthorityComparable();
      this.MeasureKentuckyContractChanges();
      this.IsContractRenewedWithoutCompetition();
      this.StageKentuckyContractCandidate();
    }
  }

  private SelectKentuckyContractVersions() {
    this.KentuckyContractVersions = this.CurrentContractVersions.filter(row => row.state === 'KY');
  }

  private IsKentuckyRegisterComplete() {
    this.KentuckyRegisterIsComplete = this.KentuckyContractVersions.length ===
      this.ContractVersionGroups.filter(rows => rows[0].state === 'KY').length &&
      this.KentuckyContractVersions.every(row =>
        publicCode.test(row.agencyCode) && sourceDate.test(row.startDate) && row.amendmentNumber !== WITHHELD && row.amendmentNumber >= 0);
  }

  private GroupKentuckyContractsByAgencyAndFiscalYear() {
    this.KentuckyContractCohorts = [...groupRows(this.KentuckyRegisterIsComplete ? this.KentuckyContractVersions : [],
      row => `${row.agencyCode}/${kentuckyFiscalYear(row.startDate)}`).values()];
    this.KentuckyCohortCount = this.KentuckyContractCohorts.length;
  }

  private IsKentuckyAuthorityComparable() {
    // A coded method is accepted only with an explicit source classification.
    this.KentuckyAuthorityIsComparable = this.KentuckyContractCohort.every(row =>
      row.procurementMethod === 'competitive' ||
      (row.procurementMethod === 'noncompetitive' && publicCode.test(row.authority)));
    if (this.KentuckyAuthorityIsComparable) this.KentuckyAuthorityCohortCount += 1;
  }

  private MeasureKentuckyContractChanges() {
    this.KentuckyFiscalYear = kentuckyFiscalYear(this.KentuckyContractCohort[0].startDate);
    this.KentuckyAmendedContractCount = this.KentuckyContractCohort.filter(row => row.amendmentNumber !== WITHHELD && row.amendmentNumber >= 3).length;
    this.KentuckyOtherAuthorityContractCount = this.KentuckyContractCohort.filter(
      row => row.procurementMethod === 'noncompetitive',
    ).length;
  }

  private IsContractRenewedWithoutCompetition() {
    this.KentuckyCohortHasRenewalOrCompetitionCandidate = this.KentuckyAmendedContractCount > 0 ||
      (this.KentuckyAuthorityIsComparable && this.KentuckyOtherAuthorityContractCount > 0);
  }

  private StageKentuckyContractCandidate() {
    if (!this.KentuckyCohortHasRenewalOrCompetitionCandidate) return;
    if (this.KentuckyContractCohort.length < minimumGroup ||
      !hasSafeCount(this.KentuckyAmendedContractCount, this.KentuckyContractCohort.length) ||
      (this.KentuckyAuthorityIsComparable &&
        !hasSafeCount(this.KentuckyOtherAuthorityContractCount, this.KentuckyContractCohort.length))) {
      this.SuppressedCount += 1;
      return;
    }
    this.MeasuredRows.push({
      state: 'KY', subjectKey: this.KentuckyContractCohort[0].agencyCode,
      period: `FY ${this.KentuckyFiscalYear}`, groupCount: this.KentuckyContractCohort.length,
      evidence: this.KentuckyContractCohort.map(row => row.evidence), valueBasis: 'Published contract records',
      identifiers: this.KentuckyContractCohort.map(row => row.contractId),
      figures: {
        agencyCode: this.KentuckyContractCohort[0].agencyCode, fiscalYear: this.KentuckyFiscalYear,
        contractCount: this.KentuckyContractCohort.length, amendedCount: this.KentuckyAmendedContractCount,
        ...(this.KentuckyAuthorityIsComparable ? { otherAuthorityCount: this.KentuckyOtherAuthorityContractCount } : {}),
      },
      inputs: {
        fiscalYear: this.KentuckyFiscalYear, contractCount: this.KentuckyContractCohort.length,
        amendedCount: this.KentuckyAmendedContractCount,
        ...(this.KentuckyAuthorityIsComparable ? { otherAuthorityCount: this.KentuckyOtherAuthorityContractCount } : {}),
      },
      range: [],
      limits: ['Counts describe the term dates and amendment numbers carried in the register.',
        'The cited authority can represent a lawful reason for awarding a contract outside competitive bidding.'],
    });
  }

  private RecordContractCohortGaps() {
    if (this.KentuckyCohortCount > 0) this.MethodStatesEvaluated.add('KY');
    if (this.KentuckyCohortCount === 0) this.GapRows.push(makeGap('KY', 'contract-terms',
      'Comparable contract terms with published amendment counts were unavailable.',
      'Reconcile the Open Door register and confirm term dates and amendment numbering.'));
    if (this.KentuckyAuthorityCohortCount < this.KentuckyCohortCount) this.GapRows.push(makeGap('KY', 'contract-authority',
      'Some contracts lack a confirmed procurement method classification and cited authority.',
      'Confirm the award method codes and the cited authorities in the Open Door register.'));
    this.GapRows.push(makeGap('FL', 'contract-paid-basis',
      'A contract-dollar comparison on a confirmed paid or obligated basis was unavailable.',
      'Reconcile paid or obligated amounts to the FACTS contract universe and confirm the procurement-method classification.'));
  }

  private AssessWestVirginiaDirectory() {
    this.SelectWestVirginiaDirectoryContracts();
    this.IsWestVirginiaDirectoryComplete();
    if (!this.WestVirginiaDirectoryIsComplete) {
      this.GapRows.push(makeGap('WV', 'contract-directory-coverage',
        'A reconciled statewide directory snapshot with published expiration dates and change-order counts was unavailable.',
        'Reconcile a complete Purchasing Division statewide contracts directory snapshot with dated terms and change orders.'));
      return;
    }
    this.MethodStatesEvaluated.add('WV');
    this.MeasureWestVirginiaAmendmentsAndExpirations();
    this.CanWestVirginiaExpirationCountBePublished();
    this.StageWestVirginiaContractCandidate();
    this.GapRows.push(makeGap('WV', 'contract-directory-history',
      'The current statewide contracts directory does not cover three fiscal years.',
      'Obtain dated statewide directory snapshots and reconcile awards and change orders for at least three fiscal years.'));
  }

  private SelectWestVirginiaDirectoryContracts() {
    this.WestVirginiaContractVersions = this.CurrentContractVersions.filter(row => row.state === 'WV');
    this.WestVirginiaDirectoryContractCount = this.ContractVersionGroups.filter(rows => rows[0].state === 'WV').length;
  }

  private IsWestVirginiaDirectoryComplete() {
    this.WestVirginiaDirectoryIsComplete = this.WestVirginiaContractVersions.length > 0 &&
      this.WestVirginiaContractVersions.length === this.WestVirginiaDirectoryContractCount &&
      new Set(this.WestVirginiaContractVersions.map(row => row.evidence.date)).size === 1 &&
      this.WestVirginiaContractVersions.every(row => row.amendmentNumber !== WITHHELD && row.amendmentNumber >= 0 && sourceDate.test(row.endDate));
  }

  private MeasureWestVirginiaAmendmentsAndExpirations() {
    this.WestVirginiaSnapshotDate = this.WestVirginiaContractVersions[0].evidence.date;
    this.WestVirginiaAmendedContracts = this.WestVirginiaContractVersions.filter(row => row.amendmentNumber !== WITHHELD && row.amendmentNumber >= 3);
    this.WestVirginiaExpiringCount = this.WestVirginiaAmendedContracts
      .map(row => (Date.parse(row.endDate) - Date.parse(this.WestVirginiaSnapshotDate)) / 86_400_000)
      .filter(daysFromSnapshot => daysFromSnapshot >= 0 && daysFromSnapshot <= 90).length;
  }

  private CanWestVirginiaExpirationCountBePublished() {
    this.WestVirginiaExpirationCountCanBePublished = hasSafeCount(
      this.WestVirginiaExpiringCount, this.WestVirginiaAmendedContracts.length,
    );
  }

  private StageWestVirginiaContractCandidate() {
    if (this.WestVirginiaAmendedContracts.length === 0) return;
    if (this.WestVirginiaAmendedContracts.length < minimumGroup ||
      !hasSafeCount(this.WestVirginiaAmendedContracts.length, this.WestVirginiaDirectoryContractCount)) {
      this.SuppressedCount += 1;
      return;
    }
    if (!this.WestVirginiaExpirationCountCanBePublished) this.SuppressedCount += 1;
    this.MeasuredRows.push({
      state: 'WV', subjectKey: 'statewide-contract-directory', period: this.WestVirginiaSnapshotDate,
      groupCount: this.WestVirginiaAmendedContracts.length,
      evidence: this.WestVirginiaContractVersions.map(row => row.evidence), valueBasis: 'Published change-order and term records',
      identifiers: this.WestVirginiaAmendedContracts.map(row => row.contractId),
      figures: {
        contractCount: this.WestVirginiaDirectoryContractCount, amendedCount: this.WestVirginiaAmendedContracts.length,
        ...(this.WestVirginiaExpirationCountCanBePublished ? { expiringCount: this.WestVirginiaExpiringCount } : {}),
      },
      inputs: {
        snapshotDate: this.WestVirginiaSnapshotDate, directoryCount: this.WestVirginiaDirectoryContractCount,
        ...(this.WestVirginiaExpirationCountCanBePublished ? { expirationWindowDays: 90 } : {}),
      },
      range: [],
      limits: ['West Virginia records renewals as change orders in the statewide directory.',
        'The directory snapshot does not supply historical expenditure or years since competitive award.'],
    });
  }

  private ReadThresholdReferences() {
    this.ThresholdAuthorities = this.References.thresholdAuthorities;
    this.ConfirmedThresholdApplicability = this.References.confirmedThresholdApplicability;
  }

  private MatchThresholdAuthoritiesWithConfirmedApplicability() {
    this.ThresholdRules = this.ConfirmedThresholdApplicability.flatMap(applicability => {
      const authorities = this.ThresholdAuthorities.filter(authority =>
        authority.state === applicability.state && authority.id === applicability.authorityId);
      return authorities.length === 1 ? [{ ...applicability, authority: authorities[0] }] : [];
    });
  }

  private GroupPurchaseOrderBands() {
    this.PurchaseBandsByAgency = groupRows(this.InputRows.bands.filter(row => row.grain === 'purchase-order'),
      row => `${row.state}/${row.agencyCode}/${row.fiscalYear}`);
  }

  private ComparePurchaseCountsAtThresholds() {
    for (this.ThresholdRule of this.ThresholdRules) {
      this.SelectPurchaseOrderBands();
      this.MeasureThresholdAndPlaceboControls();
      this.IsAmountMassAboveExpectedBelowThreshold();
      this.StageThresholdCandidate();
    }
    this.RecordThresholdGaps();
  }

  private SelectPurchaseOrderBands() {
    this.PurchaseBands = this.PurchaseBandsByAgency.get(
      `${this.ThresholdRule.state}/${this.ThresholdRule.agencyCode}/${this.ThresholdRule.fiscalYear}`,
    ) ?? [];
  }

  private MeasureThresholdAndPlaceboControls() {
    this.ThresholdControls = [];
    if (!isPackState(this.ThresholdRule.state) || !publicCode.test(this.ThresholdRule.agencyCode) ||
      !this.ThresholdRule.authority.citation || this.ThresholdRule.grain !== 'purchase-order' ||
      !isSafeSource(this.ThresholdRule.evidence) ||
      !(this.ThresholdRule.authority.threshold > 0 && this.ThresholdRule.bandWidth > 0 && this.ThresholdRule.window > 0) ||
      !Number.isInteger(this.ThresholdRule.window / this.ThresholdRule.bandWidth) ||
      this.PurchaseBands.reduce((sum, row) => sum + row.paymentCount, 0) < 1_000) return;
    for (this.ThresholdBoundary of [this.ThresholdRule.authority.threshold,
      this.ThresholdRule.authority.threshold - 8 * this.ThresholdRule.window,
      this.ThresholdRule.authority.threshold + 8 * this.ThresholdRule.window]) {
      this.SelectBandsAroundThreshold();
      this.CanThresholdBandsBeCompared();
      this.MeasureExpectedPurchaseCounts();
      this.RecordThresholdControl();
    }
  }

  private SelectBandsAroundThreshold() {
    this.ThresholdBands = this.PurchaseBands.filter(band => band.lower >= this.ThresholdBoundary - 6 * this.ThresholdRule.window &&
      band.upper <= this.ThresholdBoundary + 6 * this.ThresholdRule.window)
      .sort((left, right) => left.lower - right.lower);
  }

  private CanThresholdBandsBeCompared() {
    // A missing band may have been withheld. It can never be fitted as zero.
    this.ThresholdBandsCanBeCompared = this.ThresholdBands.length === 12 * this.ThresholdRule.window / this.ThresholdRule.bandWidth &&
      this.ThresholdBands.every((band, index) =>
        band.lower === this.ThresholdBoundary - 6 * this.ThresholdRule.window + index * this.ThresholdRule.bandWidth &&
        band.upper === band.lower + this.ThresholdRule.bandWidth && band.paymentCount >= minimumGroup);
  }

  private MeasureExpectedPurchaseCounts() {
    if (!this.ThresholdBandsCanBeCompared) return;
    this.ThresholdControl = {
      value: measureBunching(this.ThresholdBands.map(row => ({ midpoint: (row.lower + row.upper) / 2, count: row.paymentCount })),
        this.ThresholdBoundary, this.ThresholdRule.window, BUNCHING_BOOTSTRAP_SEED),
      bands: this.ThresholdBands,
    };
  }

  private RecordThresholdControl() {
    if (this.ThresholdBandsCanBeCompared) this.ThresholdControls.push(this.ThresholdControl);
  }

  private IsAmountMassAboveExpectedBelowThreshold() {
    this.AmountMassIsAboveExpectedBelowThreshold = this.ThresholdControls.length === 3 &&
      this.ThresholdControls[0].value.belowRange[0] >= 1 && this.ThresholdControls[0].value.aboveRange[0] >= 1 &&
      this.ThresholdControls.slice(1).every(({ value }) => value.belowRange[0] < 1 || value.aboveRange[0] < 1);
  }

  private StageThresholdCandidate() {
    if (this.ThresholdControls.length !== 3) return;
    this.MethodStatesEvaluated.add(this.ThresholdRule.state);
    if (!this.AmountMassIsAboveExpectedBelowThreshold) return;
    this.MeasuredRows.push({
      state: this.ThresholdRule.state, subjectKey: `${this.ThresholdRule.agencyCode}/${this.ThresholdRule.authority.threshold}`,
      period: `FY ${this.ThresholdRule.fiscalYear}`, groupCount: this.ThresholdControls[0].value.observedBelow,
      evidence: [this.ThresholdRule.evidence, ...this.ThresholdControls.flatMap(control => control.bands.map(band => band.evidence))],
      citationUris: [this.ThresholdRule.authority.uri],
      valueBasis: 'Counts of purchases by value band',
      identifiers: [this.ThresholdRule.agencyCode, this.ThresholdRule.authority.citation],
      figures: {
        agencyCode: this.ThresholdRule.agencyCode, fiscalYear: this.ThresholdRule.fiscalYear, threshold: this.ThresholdRule.authority.threshold,
        windowLower: this.ThresholdRule.authority.threshold - this.ThresholdRule.window,
        observedCount: this.ThresholdControls[0].value.observedBelow, predictedCount: this.ThresholdControls[0].value.predictedBelow,
      },
      inputs: {
        threshold: this.ThresholdRule.authority.threshold, bandWidth: this.ThresholdRule.bandWidth, window: this.ThresholdRule.window,
        bootstrapSeed: BUNCHING_BOOTSTRAP_SEED, replicates: 399,
        thresholdAuthority: this.ThresholdRule.authority,
        controls: this.ThresholdControls.map(control => ({
          estimate: control.value, bands: control.bands.map(({ lower, upper, paymentCount }) => ({ lower, upper, paymentCount })),
        })),
      },
      range: this.ThresholdControls[0].value.belowRange,
      limits: ['Standard catalog prices and round price points can produce this pattern. The intervals condition on observed window counts.'],
    });
  }

  private RecordThresholdGaps() {
    this.GapRows.push(...packStates.filter(state => !this.MethodStatesEvaluated.has(state)).map(state =>
      makeGap(state, 'purchase-threshold-input',
        this.ThresholdAuthorities.some(authority => authority.state === state)
          ? 'A published procurement threshold is available. Its applicability to a reconciled agency-year purchase order cohort remains unconfirmed.'
          : 'A published agency-year procurement threshold and complete purchase-order histogram were unavailable.',
        `${this.References.thresholdUnblockByState[state]} Reconcile purchase-order bands across the threshold and both comparison boundaries.`)));
  }

  private async PublishMethodCandidates() {
    this.RecordAuthoritativeInputLoadIds();
    this.RecordSourceCoverageGaps();
    this.GradeCandidateConfidence();
    this.SuppressSmallGroups();
    this.ComposeClaimRows();
    this.ClassifyMethodCoverage();
    await this.BeginCandidateTransaction();
    await this.ReplaceMethodCandidates();
    this.CountDetectedRows();
    await this.CompleteMethodLoadHistory();
    await this.CommitCandidateTransaction();
  }

  private RecordAuthoritativeInputLoadIds() {
    this.InputLoadIds = this.InputRows.sourceLoadIds;
  }

  private RecordSourceCoverageGaps() {
    for (const [requestId, template] of Object.entries(SOURCE_GAP_TEMPLATES)) {
      if (!template.methods.includes(this.MethodCode) || this.InputRows.succeededRequests.includes(requestId)) continue;
      this.GapRows.push(...template.states.map(state => makeGap(state, requestId, template.reason, template.unblockPath)));
    }
  }

  private ClassifyMethodCoverage() {
    for (this.PackState of packStates) {
      if (!this.MethodStatesEvaluated.has(this.PackState)) continue;
      this.MethodCoverage[this.PackState] = this.GapRows.some(row => row.state_code === this.PackState) ? 'partial' : 'run';
      if (this.GapRows.some(row => row.state_code === this.PackState &&
        ['claim-provenance', 'candidate-publication-terms'].includes(row.gap_code))) {
        this.MethodCoverageDetail[this.PackState] = 'The screen withheld results pending eligible source evidence.';
      } else if (this.MethodCode === 'E01' && this.PeerSpendingComparisonCount > 0 &&
        !this.CandidateRows.some(row => row.state_code === this.PackState && row.figures.measure === 'expenditure')) {
        this.MethodCoverageDetail[this.PackState] = 'The spending benchmark ran and returned no candidates.';
      }
    }
  }

  private GradeCandidateConfidence() {
    this.ConfidenceGrade = this.MethodCode === 'E14' ? 1 : 2;
  }

  private SuppressSmallGroups() {
    this.SuppressedCount += this.MeasuredRows.filter(row => row.groupCount < minimumGroup).length;
    this.MeasuredRows = this.MeasuredRows.filter(row => row.groupCount >= minimumGroup);
  }

  private ComposeClaimRows() {
    for (const candidate of this.MeasuredRows) {
      const provenance = [...new Map(candidate.evidence.map(item => [item.loadId, item])).values()]
        .sort((left, right) => left.loadId.localeCompare(right.loadId));
      const asOfDate = provenance.map(item => item.date).sort()[0];
      if (provenance.length === 0 || !provenance.every(isSafeSource)) {
        this.GapRows.push(makeGap(candidate.state, 'claim-provenance',
          'A candidate lacks source archive, date or publisher reconciliation evidence.',
          'Verify a publisher citation and archive the source files and control totals in the reconciled load.'));
        continue;
      }
      const key = { state_code: candidate.state, subject_key: candidate.subjectKey, period: candidate.period };
      const figures = candidate.figures;
      const claim: LedgerRow['claim'] = {
        formulaId: this.MethodCode, methodVersion: this.MethodVersion, formula: formulas[this.MethodCode],
        inputLoadIds: provenance.map(item => item.loadId), inputs: candidate.inputs,
        figure: figures, range: candidate.range, confidenceGrade: this.ConfidenceGrade,
        reviewer: 'DecisionPro source reconciliation and method checks',
        sourceUris: [...new Set([...(candidate.citationUris ?? []), ...provenance.flatMap(item => item.publicationUris ?? [item.uri])])],
        sourceObjectIds: provenance.flatMap(item => item.objects.map(object => object.id)),
        sourceHashes: provenance.flatMap(item => item.objects.map(object => object.hash)),
        identifiers: candidate.identifiers, valueBasis: candidate.valueBasis, period: candidate.period, asOfDate,
        reconciliation: provenance.map(item => ({
          loadId: item.loadId, sourceRowCount: item.rowCount, asOfDate: item.date, result: 'Source load reconciled',
        })),
        limits: candidate.limits,
      };
      if (containsAnyTextTerm({ key, claim }, EXTERNAL_PROHIBITED_TERMS)) {
        this.GapRows.push(makeGap(candidate.state, 'candidate-publication-terms',
          'A source identifier cannot be displayed in the pack.',
          'Use a neutral, traceable publisher citation for the source identifier.'));
        continue;
      }
      this.CandidateRows.push({ ...key, as_of_date: asOfDate, group_count: candidate.groupCount, figures });
      this.ClaimRows.push({ ...key, claim });
    }
    this.GapRows = [...new Map(this.GapRows.map(row => [`${row.state_code}/${row.gap_code}`, row])).values()];
    this.GapCount = this.GapRows.length;
    this.CandidateRows.sort((left, right) =>
      left.state_code.localeCompare(right.state_code) || left.period.localeCompare(right.period) ||
      left.subject_key.localeCompare(right.subject_key));
    this.CandidateCount = this.CandidateRows.length;
  }

  private async BeginCandidateTransaction() {
    if (!this.MethodLoadHistoryIsOpen || this.TransactionHandle !== 'INITIAL' ||
      this.CandidateRows.length !== this.ClaimRows.length) return;
    // architecture-record: T1 A1 L1 R1 ADR-002
    await this.Client.query('BEGIN');
    this.TransactionHandle = 'OPEN';
  }

  private async OpenMethodLoadHistory() {
    if (!this.MethodRequestId || !this.LoadHistoryId || this.MethodLoadHistoryIsOpen) return;
    // architecture-record: T1 L1 R1 ADR-002
    await InsertLoadHistory(this.Client as pg.PoolClient, {
      load_history_id: this.LoadHistoryId, data_request_id: this.MethodRequestId,
      started_at: new Date(), source_uri: 'DecisionPro Efficiency Analysis', load_class: 'REAL',
    });
  }

  private MarkMethodLoadHistoryOpen() {
    this.MethodLoadHistoryIsOpen = true;
  }

  private RecordMethodDetectionFailure() {
    this.DetectionErrors.push('The method slice could not be completed. Its previous successful result remains eligible.');
    this.DetectedRowCount = 0;
  }

  private async FailMethodLoadHistory() {
    if (!this.MethodLoadHistoryIsOpen || this.TransactionHandle === 'OPEN') return;
    // architecture-record: T1 A1 R1 ADR-002
    await CompleteLoadHistory(this.Client as pg.PoolClient, this.LoadHistoryId, {
      status: 'FAILED', row_count: 0, notes: this.DetectionErrors.join(' '),
    }, 'RUNNING');
  }

  private async ReplaceMethodCandidates() {
    if (this.TransactionHandle !== 'OPEN' || this.CandidateRows.length !== this.ClaimRows.length) return;
    [this.CandidateWriteCounts] = (await this.Client.query<typeof this.CandidateWriteCounts>(`
      WITH rows AS (
        SELECT * FROM jsonb_to_recordset($3::jsonb) AS rows(state_code text, subject_key text, period text,
          as_of_date date, group_count integer, figures jsonb)
      ), candidates AS (
        INSERT INTO bw_dso.dso_efficiency_candidate
          (state_code, method_code, subject_key, period, status, as_of_date, group_count, figures, load_history_id)
        SELECT state_code, $2, subject_key, period, 'detected', as_of_date, group_count, figures, $1 FROM rows
        RETURNING state_code, subject_key, period
      ), claims AS (
        INSERT INTO bw_dso.dso_efficiency_candidate_claim
          (state_code, method_code, subject_key, period, claim, load_history_id)
        SELECT claim.state_code, $2, claim.subject_key, claim.period, claim.claim, $1
        FROM jsonb_to_recordset($4::jsonb) AS claim(state_code text, subject_key text, period text, claim jsonb)
        JOIN candidates USING (state_code, subject_key, period)
        RETURNING 1
      ), gaps AS (
        INSERT INTO bw_dso.dso_efficiency_screen_gap
          (state_code, method_code, gap_code, reason, unblock_path, load_history_id)
        SELECT state_code, $2, gap_code, reason, unblock_path, $1
        FROM jsonb_to_recordset($5::jsonb) AS gap(state_code text, gap_code text, reason text, unblock_path text)
        RETURNING 1
      )
      SELECT (SELECT count(*)::int FROM candidates) AS candidates,
             (SELECT count(*)::int FROM claims) AS claims,
             (SELECT count(*)::int FROM gaps) AS gaps
    `, [this.LoadHistoryId, this.MethodCode, JSON.stringify(this.CandidateRows), JSON.stringify(this.ClaimRows),
      JSON.stringify(this.GapRows)])).rows;
    if (!this.CandidateWriteCounts || this.CandidateWriteCounts.candidates !== this.CandidateCount ||
      this.CandidateWriteCounts.claims !== this.ClaimRows.length || this.CandidateWriteCounts.gaps !== this.GapCount) {
      throw new Error('Candidate, claim ledger and gap row counts did not reconcile.');
    }
  }

  private CountDetectedRows() {
    this.DetectedRowCount = this.CandidateWriteCounts.candidates;
  }

  private async CompleteMethodLoadHistory() {
    if (!this.MethodLoadHistoryIsOpen || this.TransactionHandle !== 'OPEN' || this.DetectedRowCount !== this.CandidateCount) return;
    // architecture-record: T1 A1 R1 ADR-002
    await CompleteLoadHistory(this.Client as pg.PoolClient, this.LoadHistoryId, {
      status: 'SUCCEEDED', row_count: this.DetectedRowCount,
      notes: JSON.stringify({ methodVersion: this.MethodVersion, sourceLoadIds: this.InputLoadIds, gaps: this.GapRows.length,
        suppressed: this.SuppressedCount, coverage: this.MethodCoverage, coverageDetail: this.MethodCoverageDetail }),
    }, 'RUNNING');
  }

  private async CommitCandidateTransaction() {
    if (this.TransactionHandle !== 'OPEN') return;
    // architecture-record: T1 A1 R1 ADR-002
    await this.Client.query('COMMIT');
    this.TransactionHandle = 'INITIAL';
  }

  private async RollBackCandidateTransaction() {
    if (this.TransactionHandle !== 'OPEN') return;
    // architecture-record: T1 A1 R1 ADR-002
    await this.Client.query('ROLLBACK');
    this.TransactionHandle = 'INITIAL';
  }
}
