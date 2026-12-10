import type { EfficiencySourceDefinition } from '../lib/efficiencySourceLoadPersistence.js';

export const EFFICIENCY_SOURCE_DEFINITIONS = {
  spending: {
    KY: {
      requestId: 'efficiency-spending-ky',
      systemId: 'KY_EFFICIENCY_OPEN_DOOR_SPENDING',
      publisher: 'Kentucky Open Door',
      title: 'Kentucky Open Door spending',
      uri: 'https://transparency.ky.gov/search/Pages/spendingsearch.aspx',
      unblock: 'Confirm the spending aggregate and date slices against the Kentucky Open Door service, then reload the complete slice.',
    },
    FL: {
      requestId: 'efficiency-spending-fl',
      systemId: 'FL_EFFICIENCY_DFS_VENDOR_PAYMENTS',
      publisher: 'Florida Department of Financial Services',
      title: 'Florida vendor payments',
      uri: 'https://myfloridacfo.com/transparency/vendorpayments',
      unblock: 'Obtain the Florida Department of Financial Services vendor-payment file layout and same-period published totals, then reload the complete slice.',
    },
    WV: {
      requestId: 'efficiency-spending-wv',
      systemId: 'WV_EFFICIENCY_CHECKBOOK',
      publisher: 'West Virginia State Auditor',
      title: 'West Virginia checkbook vendor payments',
      uri: 'https://westvirginia.opengov.com/data/#/52532/query=92FFA6FF37AE8F981BEA2B70E718C3AF&embed=y',
      unblock: 'Obtain a publisher-supported vendor-payment read with matching counts and dollar controls from the West Virginia State Auditor, then reload the complete fiscal-year slice.',
    },
  },
  contracts: {
    KY: {
      requestId: 'efficiency-contracts-ky',
      systemId: 'KY_EFFICIENCY_OPEN_DOOR_CONTRACTS',
      publisher: 'Kentucky Open Door',
      title: 'Kentucky Open Door contracts',
      uri: 'https://transparency.ky.gov/search/Pages/contractsearch.aspx',
      unblock: 'Confirm the Kentucky Open Door contract document count and paging, then reload the complete contract snapshot.',
    },
    FL: {
      requestId: 'efficiency-contracts-fl',
      systemId: 'FL_EFFICIENCY_FACTS',
      publisher: 'Florida Department of Financial Services',
      title: 'Florida Accountability Contract Tracking System',
      uri: 'https://facts.fldfs.com/',
      unblock: 'Obtain a complete Florida Accountability Contract Tracking System extract and published control totals from the Florida Department of Financial Services.',
    },
    WV: {
      requestId: 'efficiency-contracts-wv',
      systemId: 'WV_EFFICIENCY_STATEWIDE_CONTRACTS',
      publisher: 'West Virginia Purchasing Division',
      title: 'West Virginia statewide contracts directory',
      uri: 'https://www.state.wv.us/admin/purchase/SWC/default.html',
      unblock: 'Confirm the statewide contract listing and change-order counts with the West Virginia Purchasing Division, then retry the directory load.',
    },
  },
} satisfies Record<'spending' | 'contracts', Record<'KY' | 'FL' | 'WV', EfficiencySourceDefinition>>;

export type EfficiencyStateCode = keyof typeof EFFICIENCY_SOURCE_DEFINITIONS.spending;
export type EfficiencyStateSource = keyof typeof EFFICIENCY_SOURCE_DEFINITIONS;
