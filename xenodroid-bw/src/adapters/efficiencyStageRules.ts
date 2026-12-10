import { ORGANIZATION_LABEL_MARKERS } from '../atoms/ChainLabelAtoms.js';

export type EfficiencyRuleParameters = Readonly<Record<string, string | number | readonly (string | number)[]>>;

const finalWeekDisclosure = {
  minimumPaymentCount: 11,
  finalWeekFiscalMonth: 12,
  finalWeekStartDay: 24,
} as const;
const organizationLabelDisclosure = { organizationLabelMarkers: ORGANIZATION_LABEL_MARKERS } as const;
const stateFunctionCoverage = { firstYear: 2010, stateCount: 50, governmentType: '002' } as const;
const aspepCoverage = {
  ...stateFunctionCoverage, lastYear: 2025, exactMatchTolerance: 0,
  functionRosterChangeYear: 2012, earlyFunctionCount: 31, laterFunctionCount: 38,
} as const;

/** Owner-published staging rules. Staging adapters report the complete parameter set they used. */
export const EFFICIENCY_STAGE_RULES = {
  'efficiency-spending-ky': {
    ...finalWeekDisclosure, closedFiscalYears: 5, departmentObjectToleranceCents: 0, paymentBandDollars: 100,
  },
  'efficiency-spending-fl': { ...finalWeekDisclosure, reconciliation: 'identical-population-external-control-required' },
  'efficiency-spending-wv': { ...finalWeekDisclosure, closedFiscalYears: 5, amountToleranceCents: 0, paymentCountTolerance: 0 },
  'efficiency-contracts-ky': { rowCountTolerance: 0, vendorDisclosure: 'withheld' },
  'efficiency-contracts-fl': { requestBoundary: 'public-pages-only', reconciliation: 'complete-extract-and-count-required' },
  'efficiency-contracts-wv': {
    ...organizationLabelDisclosure, contractCountTolerance: 0, changeOrderCountTolerance: 0,
    vendorsPerListing: 1, contractsPerVendorListing: 1,
  },
  'efficiency-load-asfin': { ...stateFunctionCoverage, nationalControlToleranceUnits: 25.5 },
  'efficiency-load-aspep-payroll': aspepCoverage,
  'efficiency-load-aspep-fte': aspepCoverage,
  'efficiency-load-population': { stateAndDistrictCount: 51, stateCount: 50, nationalControlTolerance: 0 },
  'efficiency-load-prices': {
    firstYear: 2010, annualAverageTolerance: 0.00051,
    quarterCount: 4, monthCount: 12, cpiShortYear: 2025, cpiShortYearMonthCount: 11,
  },
  'efficiency-load-needs': { firstYear: 2021, lastYear: 2025, landAreaToleranceSquareMeters: 0, acsCountTolerance: 0 },
  'efficiency-load-fac-single-audits': {
    ...organizationLabelDisclosure, publishedDownloadYears: [2023, 2024, 2025, 2026],
    minimumStateCount: 11, countTolerance: 0,
  },
} as const satisfies Readonly<Record<string, EfficiencyRuleParameters>>;

export type EfficiencyRuleSource = keyof typeof EFFICIENCY_STAGE_RULES;
