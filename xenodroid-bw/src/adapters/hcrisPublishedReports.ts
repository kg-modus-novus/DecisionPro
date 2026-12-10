// Publisher field normalization and exact report-period identifiers.
export type FacilityType = 'hospital' | 'snf';
export type FacilityRow = {
  ccn: string;
  facilityType: FacilityType;
  reportYear: string;
  fiscalEnd: string;
  fiscalStart: string;
  facilityName: string;
  state: string;
  county: string;
  numberOfBeds: number | null;
  totalDaysMedicaid: number | null;
  totalDaysAll: number | null;
  netPatientRevenue: number | null;
  totalOtherIncome: number | null;
  netIncome: number | null;
  totalIncome: number | null;
  totalCosts: number | null;
  totalAssets: number | null;
  totalLiabilities: number | null;
  totalFundBalances: number | null;
  cashOnHand: number | null;
  uncompensatedCare: number | null;
};

/** Case-insensitive field lookup — CMS's Hospital and SNF cost-report
 * datasets use inconsistent casing for the same concept between the two
 * files (e.g. "Total Liabilities" vs "Total liabilities"); learned the hard
 * way in OFR-03 that pinning to one dataset's exact casing breaks silently
 * on the next one. */
export function field(row: Record<string, unknown>, ...names: string[]): string {
  const lower = new Map(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]));
  for (const name of names) {
    const value = lower.get(name.toLowerCase());
    if (value != null && String(value).trim()) return String(value).trim();
  }
  return '';
}

function num(row: Record<string, unknown>, ...names: string[]): number | null {
  const raw = field(row, ...names);
  if (!raw) return null;
  const value = Number(raw.replace(/,/g, ''));
  return Number.isFinite(value) ? value : null;
}


export const HCRIS_REQUEST = 'DR-REAL-CMS-HCRIS';
export const HCRIS_ROLLUP_SOURCE = 'CMS HCRIS — computed facility-distress metrics';
export const HCRIS_SELECTION_POLICY = 'latest-fiscal-end-per-state-type-ccn/v1';

export type HcrisSourceAttestation = {
  state: string; facilityType: FacilityType; objectKey: string; contentHash: string; bytes: number; sourceUri: string;
  rawRowCount: number; facilityCount: number; undatedRowCount: number; ambiguousFacilityCount: number;
};
export type HcrisSnapshotAttestation = {
  selectionPolicy: typeof HCRIS_SELECTION_POLICY;
  sources: HcrisSourceAttestation[];
  selectedPeriods: { state: string; facilityType: FacilityType; ccn: string; fiscalStart: string; fiscalEnd: string }[];
};

export function ReadPublishedHcrisReports(raw: Record<string, unknown>[], facilityType: FacilityType) {
  return raw.map((row) => {
      const fiscalStart = field(row, 'Fiscal Year Begin Date');
      const fiscalEnd = field(row, 'Fiscal Year End Date');
      return {
        ccn: field(row, 'Provider CCN'),
        facilityType,
        reportYear: fiscalEnd.slice(0, 4), fiscalStart, fiscalEnd,
        facilityName: field(row, 'Hospital Name', 'Facility Name'),
        state: field(row, 'State Code'),
        county: field(row, 'County'),
        numberOfBeds: num(row, 'Number of Beds'),
        totalDaysMedicaid: num(row, 'Total Days Title XIX'),
        totalDaysAll: num(row, 'Total Days (V + XVIII + XIX + Unknown)', 'Total Days Total'),
        netPatientRevenue: num(row, 'Net Patient Revenue'),
        totalOtherIncome: num(row, 'Total Other Income'),
        netIncome: num(row, 'Net Income'),
        totalIncome: num(row, 'Total Income'),
        totalCosts: num(row, 'Total Costs'),
        totalAssets: num(row, 'Total Assets'),
        totalLiabilities: num(row, 'Total Liabilities'),
        totalFundBalances: num(row, 'Total Fund Balances'),
        cashOnHand: num(row, 'Cash on Hand and in Banks'),
        uncompensatedCare: num(row, 'Total Unreimbursed and Uncompensated Care'),
      };
    });
}
