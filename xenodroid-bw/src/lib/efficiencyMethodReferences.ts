import type { SourceEvidence } from './efficiencyCandidateInputs.js';

export type EfficiencyState = 'KY' | 'FL' | 'WV';
export type DiscretionaryClassReference = { state: EfficiencyState; objectClass: string; citation: string; label: string };
export type PublishedThresholdAuthority = {
  id: string; state: EfficiencyState; citation: string; uri: string; threshold: number;
  version: string; scope: string;
};
export type ConfirmedThresholdApplicability = {
  authorityId: string; state: EfficiencyState; agencyCode: string; fiscalYear: number;
  window: number; bandWidth: number; grain: 'purchase-order'; evidence: SourceEvidence;
};
export type EfficiencyMethodReferences = {
  discretionaryClasses: readonly DiscretionaryClassReference[];
  thresholdAuthorities: readonly PublishedThresholdAuthority[];
  confirmedThresholdApplicability: readonly ConfirmedThresholdApplicability[];
  thresholdUnblockByState: Readonly<Record<EfficiencyState, string>>;
};

// Kentucky Open Door ClassCode (a broader grain than ObjectCode).
// Read 2026-12-10 from SpendingListData. The allowlist limits this screen to
// identifiable equipment classes. Payroll, formula aid and similar categories
// cannot qualify. The publisher has no fiscal-year versioned code crosswalk.
const kySpendingClasses = 'https://secure2.kentucky.gov/TransparencyWebApi/v1/SpendingListData?ListType=CODES';

export const EFFICIENCY_METHOD_REFERENCES: EfficiencyMethodReferences = {
  discretionaryClasses: [
    { state: 'KY', objectClass: '620', label: 'Computer equipment', citation: kySpendingClasses },
    { state: 'KY', objectClass: '710', label: 'Computer equipment', citation: kySpendingClasses },
    { state: 'KY', objectClass: '712', label: 'Movable equipment and furnishings', citation: kySpendingClasses },
  ],
  // Published amount is an input to the screen only after a separate
  // agency/year applicability record identifies a reconciled purchase grain.
  thresholdAuthorities: [
    {
      id: 'ky-krs-45a-100-1a', state: 'KY', citation: 'KRS 45A.100(1)(a)',
      uri: 'https://apps.legislature.ky.gov/law/Statutes/statute.aspx?id=54630',
      threshold: 1_000, version: 'Effective April 27, 2024',
      scope: 'Standard small-purchase limit for covered nonconstruction purchases. Higher delegations and specified bodies have different limits.',
    },
    {
      id: 'fl-section-287-category-two', state: 'FL', citation: 'Florida Statutes 287.017(2) and 287.057(1)',
      uri: 'https://www.leg.state.fl.us/statutes/index.cfm?App_mode=Display_Statute&URL=0200-0299/0287/Sections/0287.017.html',
      threshold: 35_000, version: '2026 Florida Statutes',
      scope: 'Category Two amount for competitive solicitation of covered commodities and contractual services. Confirm the statutory exceptions.',
    },
    {
      id: 'wv-purchasing-handbook-5-2-1-1', state: 'WV', citation: 'West Virginia Purchasing Division Procedures Handbook, section 5.2.1.1',
      uri: 'https://www.state.wv.us/admin/purchase/Handbook/2024/handbook.pdf',
      threshold: 5_000, version: 'Revised December 11, 2024',
      scope: 'Standard no-bid threshold for delegated procurement of covered commodities and services. Verify scope, exceptions and aggregate requirements.',
    },
  ],
  confirmedThresholdApplicability: [],
  thresholdUnblockByState: {
    KY: 'Match reconciled purchase orders to the applicable agency authority under KRS 45A.100 and any higher delegation.',
    FL: 'Match reconciled purchase orders to the competition rule in Florida Statutes 287.017 and 287.057 and verify exceptions.',
    WV: 'Match reconciled purchase orders to the applicable delegation under section 5 of the Purchasing Division handbook.',
  },
};

// 2024 OMB Compliance Supplement, Part 2 and Part 5. Labels are controlled
// publisher-derived text. Raw, free-form titles never cross into the pack.
export const EFFICIENCY_AUDIT_CLUSTER_NAMES: Readonly<Record<string, string>> =
{
  '10.551': 'SNAP Cluster', '10.561': 'SNAP Cluster',
  '10.553': 'Child Nutrition Cluster', '10.555': 'Child Nutrition Cluster',
  '10.556': 'Child Nutrition Cluster', '10.559': 'Child Nutrition Cluster', '10.582': 'Child Nutrition Cluster',
  '17.225': 'Unemployment Insurance',
  '20.205': 'Highway Planning and Construction Cluster', '20.219': 'Highway Planning and Construction Cluster',
  '84.027': 'Special Education Cluster', '84.173': 'Special Education Cluster',
  '93.044': 'Aging Cluster', '93.045': 'Aging Cluster', '93.053': 'Aging Cluster',
  '93.558': 'Temporary Assistance for Needy Families', '93.575': 'Child Care and Development Fund Cluster',
  '93.596': 'Child Care and Development Fund Cluster', '93.658': 'Foster Care Title IV-E',
  '93.775': 'Medicaid Cluster', '93.777': 'Medicaid Cluster', '93.778': 'Medicaid Cluster',
  '21.027': 'State and Local Fiscal Recovery Funds',
};
