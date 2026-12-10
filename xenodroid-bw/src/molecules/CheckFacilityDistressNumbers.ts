import type pg from 'pg';
import { config } from '../config.js';
import { psaStore } from '../psa/filesystemPsa.js';
import { Sha256 } from '../adapters/operationalPublicSources.js';
import { HCRIS_REQUEST, HCRIS_ROLLUP_SOURCE, HCRIS_SELECTION_POLICY, ReadPublishedHcrisReports } from '../adapters/hcrisPublishedReports.js';
import type { FacilityRow, HcrisSnapshotAttestation } from '../adapters/hcrisPublishedReports.js';
import { HcrisTotalMargin } from '../atoms/HcrisFinancialMetrics.js';

export type FacilityDistressAccuracyResult = {
  check_id: string;
  ok: boolean;
  expected: string;
  actual: string;
  detail: string;
};

type HeldFacility = {
  ccn: string; facility_type: string; state_code: string; county: string; report_year: string;
  total_costs: string | null; net_income: string | null; net_patient_revenue: string | null;
  total_other_income: string | null; number_of_beds: string | null; total_days_medicaid: string | null; total_days_all: string | null;
};
type HeldCounty = { state_code: string; county: string; facility_count: string; low_margin_facility_count: string; total_beds: string | null };

export class CheckFacilityDistressNumbers {
  Status: 'INITIAL' | 'SUCCEEDED' | 'FAILED' = 'INITIAL';
  ErrorMessage = '';
  Results: FacilityDistressAccuracyResult[] = [];
  SnapshotId = '';
  SourceAttestation: HcrisSnapshotAttestation | null = null;

  constructor(private readonly client: pg.PoolClient) {}

  async Run() {
    if (this.Status !== 'INITIAL') return;
    try {
      await this.ReadAuthoritativeFacilitySnapshot();
      await this.CheckRetainedReportEvidence();
      this.Status = this.Results.every(check => check.ok) ? 'SUCCEEDED' : 'FAILED';
      if (this.Status === 'FAILED') {
        this.ErrorMessage = this.Results.filter(check => !check.ok).map(check => check.check_id).join(', ');
      }
    } catch (error) {
      this.Status = 'FAILED';
      this.ErrorMessage = error instanceof Error ? error.message : String(error);
    }
  }

  private async ReadAuthoritativeFacilitySnapshot() {
    const { rows: [snapshot] } = await this.client.query<{ load_history_id: string; notes: string }>(
      `SELECT load_history_id, notes FROM bw_ctl.load_history
       WHERE data_request_id=$1 AND source_uri=$2 AND load_class='REAL' AND status='SUCCEEDED'
       ORDER BY completed_at DESC NULLS LAST, load_history_id DESC LIMIT 1`, [HCRIS_REQUEST, HCRIS_ROLLUP_SOURCE],
    );
    try {
      const attestation = JSON.parse(snapshot?.notes ?? '') as HcrisSnapshotAttestation;
      if (attestation.selectionPolicy !== HCRIS_SELECTION_POLICY || attestation.sources.length !== 4 ||
        new Set(attestation.sources.map(source => `${source.state}/${source.facilityType}`)).size !== 4 ||
        !attestation.selectedPeriods.length || !snapshot) throw new Error('Incomplete attestation');
      this.SourceAttestation = attestation;
      this.SnapshotId = snapshot.load_history_id;
    } catch {
      throw new Error('Rebuild the HCRIS snapshot from the retained, hash-verified report slices.');
    }
  }

  private async CheckRetainedReportEvidence() {
    if (!this.SourceAttestation || !this.SnapshotId) return;
    const facilities = await this.client.query<HeldFacility>(
      `SELECT ccn, facility_type, state_code, county, report_year,
        total_costs::text, net_income::text, net_patient_revenue::text, total_other_income::text,
        number_of_beds::text,total_days_medicaid::text,total_days_all::text
       FROM bw_dso.dso_facility_cost_report WHERE load_class='REAL' AND load_history_id=$1`, [this.SnapshotId],
    );
    const actualCounties = await this.client.query<HeldCounty>(
      `SELECT state_code, county, facility_count::text, low_margin_facility_count::text, total_beds::text
       FROM bw_dso.dso_county_facility_rollup WHERE load_class='REAL' AND load_history_id=$1`, [this.SnapshotId],
    );
    const latestVerifiedReports: FacilityRow[] = [];
    for (const source of this.SourceAttestation.sources) {
      const retained = await psaStore.GetObject(source.objectKey);
      const published = ReadPublishedHcrisReports(JSON.parse(retained.toString('utf8')), source.facilityType);
      this.Results.push({ check_id: `OFR-HCRIS-SOURCE-${source.state}-${source.facilityType}`,
        ok: retained.length === source.bytes && Sha256(retained) === source.contentHash &&
          published.length === source.rawRowCount && published.every(row => row.state === source.state),
        expected: String(source.rawRowCount), actual: String(published.length),
        detail: 'Reconciles the retained source bytes, hash, row count and publisher state.' });

      // Independent cross-check. Read the exact cited fiscal period, ensure
      // there is no later published filing for the CCN, then compare its inputs.
      const periods = this.SourceAttestation.selectedPeriods.filter(period =>
        period.state === source.state && period.facilityType === source.facilityType);
      const held = facilities.rows.filter(row => row.state_code === source.state && row.facility_type === source.facilityType);
      const byCcn = new Map(held.map(row => [row.ccn, row]));
      let verified = 0;
      for (const period of periods) {
        const candidates = published.filter(row => row.ccn === period.ccn);
        const exact = candidates.find(row => row.fiscalStart === period.fiscalStart && row.fiscalEnd === period.fiscalEnd);
        const stored = byCcn.get(period.ccn);
        if (!exact || !stored || candidates.some(row => !row.fiscalStart || !row.fiscalEnd || row.fiscalEnd > exact.fiscalEnd) ||
          !SameReportValues(exact, stored)) continue;
        latestVerifiedReports.push(exact);
        verified += 1;
      }
      this.Results.push({ check_id: `OFR-HCRIS-LATEST-${source.state}-${source.facilityType}`,
        ok: verified === source.facilityCount && verified === periods.length && verified === held.length && verified === byCcn.size,
        expected: String(source.facilityCount), actual: String(verified),
        detail: 'Checks one latest exact fiscal-period report per certification number, including cost, margin and patient-day inputs.' });
    }

    for (const state of config.ofrStates) {
      const expected = new Map<string, FacilityRow[]>();
      for (const row of latestVerifiedReports.filter(row => row.state === state && row.county)) {
        const reports = expected.get(row.county) ?? [];
        reports.push(row);
        expected.set(row.county, reports);
      }
      const countyRows = actualCounties.rows.filter(county => county.state_code === state);
      const passing = countyRows.filter(county => {
        const reports = expected.get(county.county) ?? [];
        const negative = reports.filter(report => {
          const margin = HcrisTotalMargin(report.netIncome, report.netPatientRevenue, report.totalOtherIncome);
          return margin !== null && margin < 0;
        }).length;
        const beds = reports.flatMap(report => report.numberOfBeds === null ? [] : [report.numberOfBeds]);
        return reports.length === Number(county.facility_count) &&
          negative === Number(county.low_margin_facility_count) &&
          (beds.length ? beds.reduce((sum, value) => sum + value, 0) : null) === NumberOrNull(county.total_beds);
      }).length;
      this.Results.push({ check_id: `OFR-HCRIS-COUNTY-LATEST-${state}`,
        ok: passing === expected.size && passing === countyRows.length,
        expected: String(expected.size), actual: String(passing),
        detail: 'Reconciles every HCRIS county-label group against exact source reports, margin signs and beds.' });
    }
  }
}

function NumberOrNull(value: string | null) {
  return value === null ? null : Number(value);
}

function SameReportValues(report: FacilityRow, row: HeldFacility) {
  return report.reportYear === row.report_year && report.county === row.county &&
    report.totalCosts === NumberOrNull(row.total_costs) && report.netIncome === NumberOrNull(row.net_income) &&
    report.netPatientRevenue === NumberOrNull(row.net_patient_revenue) && report.totalOtherIncome === NumberOrNull(row.total_other_income) &&
    report.numberOfBeds === NumberOrNull(row.number_of_beds) && report.totalDaysMedicaid === NumberOrNull(row.total_days_medicaid) &&
    report.totalDaysAll === NumberOrNull(row.total_days_all);
}
