// CodeXen-Container: v1 kind=object container=RetrieveAndLoadFacilityFinancialDistress owns=hcris-facility-financial-evidence
import type pg from 'pg';
import { config } from '../config.js';
import { CompleteLoadHistory, InsertLoadHistory, newId } from '../atoms/LoadHistoryAtoms.js';
import { GovernedHttpClient } from '../atoms/GovernedHttpClient.js';
import { psaStore } from '../psa/filesystemPsa.js';
import { SafeObjectSegment, Sha256 } from '../adapters/operationalPublicSources.js';
import { HcrisTotalMargin } from '../atoms/HcrisFinancialMetrics.js';
import { field, ReadPublishedHcrisReports, HCRIS_REQUEST, HCRIS_ROLLUP_SOURCE, HCRIS_SELECTION_POLICY } from '../adapters/hcrisPublishedReports.js';
import type { FacilityRow, FacilityType, HcrisSnapshotAttestation, HcrisSourceAttestation } from '../adapters/hcrisPublishedReports.js';

const HCRIS_SYSTEM = 'CMS_HCRIS';
const periodDate = /^\d{4}-\d{2}-\d{2}$/;

type SourceSlice = { state: string; facilityType: FacilityType; sourceUri: string; objectKey: string; contentHash: string; bytes: number };
type Metric = { state_code: string; metric_id: string; metric_label: string; numeric_value: number; display_value: string; unit: string };
type County = {
  state_code: string; county: string; facility_count: number; low_margin_facility_count: number;
  total_beds: number | null; avg_medicaid_day_share: number | null; total_uncompensated_care: number | null;
};

const shown = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 0 });
const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
const median = (values: number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * Business Action: RetrieveAndLoadFacilityFinancialDistress
 * OFR-04. State-neutral (KY+FL) CMS HCRIS Hospital + SNF cost-report
 * ingestion. Every value is Medicare-cost-report basis, not Medicaid
 * payment truth — labeled at point of use. Florida's own AHCA
 * hospital-financial KPI export remains parameter-blocked
 * (GAP-FL-F-14-PARAMETERS); this is an explicitly labeled federal fallback
 * layer alongside that gap, not a silent replacement for it.
 */
export class RetrieveAndLoadFacilityFinancialDistress {
  Status: 'INITIAL' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' = 'INITIAL';
  ErrorMessage = '';
  FacilityCount = 0;
  MetricCount = 0;
  CountyCount = 0;
  private client_ = new GovernedHttpClient({ requestCeiling: 50 });

  constructor(private client: pg.PoolClient) {}

  private async fetchFacilities(uri: string, facilityType: FacilityType, state: string): Promise<Record<string, unknown>[]> {
    // Live-verified bug (2026-08-31): this CMS data-api endpoint expects the
    // equality operator as a single "=", not "==" as several third-party
    // docs suggest. An unrecognized operator value fails OPEN — the filter
    // is silently dropped and the endpoint returns unfiltered national
    // data instead of erroring. The defense-in-depth check below exists
    // specifically because this failure mode is silent.
    const params = new URLSearchParams({
      'filter[cond][path]': 'State Code',
      'filter[cond][operator]': '=',
      'filter[cond][value]': state,
      size: '2000',
    });
    const { json } = await this.client_.FetchJson<Array<Record<string, unknown>>>(`${uri}?${params.toString()}`);
    // Defense in depth: never trust the filter silently worked. Every row
    // in this response must actually carry the requested state.
    const offState = json.filter((row) => field(row, 'State Code') !== state);
    if (offState.length) {
      throw new Error(`CMS HCRIS filter did not scope to ${state}: ${offState.length} of ${json.length} returned rows carried a different state code`);
    }
    if (json.length === 0 || json.length >= 2_000) throw new Error(`HCRIS returned an empty or capped ${state} ${facilityType} slice.`);
    return json;
  }

  private SnapshotId = '';
  private Source: SourceSlice = { state: '', facilityType: 'hospital', sourceUri: '', objectKey: '', contentHash: '', bytes: 0 };
  private Sources: SourceSlice[] = [];
  private SourceBytes = Buffer.alloc(0);
  private PublishedReports: FacilityRow[] = [];
  private SelectedReports: FacilityRow[] = [];
  private FacilityReports: FacilityRow[] = [];
  private SourceAttestations: HcrisSourceAttestation[] = [];
  private Metrics: Metric[] = [];
  private CountyRollups: County[] = [];
  private State = '';
  private TransactionIsOpen = false;
  private SnapshotLockIsHeld = false;
  private RetainedSources = false;
  private AmbiguousFacilityCount = 0;
  private UnusablePeriodCount = 0;

  async Run() {
    await this.LoadHcrisFacilityEvidence();
  }

  async RebuildRetainedSnapshot() {
    this.RetainedSources = true;
    await this.LoadHcrisFacilityEvidence();
  }

  private async LoadHcrisFacilityEvidence() {
    if (this.Status !== 'INITIAL') return;
    this.InitializeFacilityEvidence();
    try {
      await this.StageFacilitySources();
      this.MeasureFacilityEvidence();
      await this.BeginFacilitySnapshot();
      await this.AcquireFacilitySnapshotLock();
      await this.OpenFacilitySnapshotLoad();
      await this.IndexFacilitySources();
      await this.ClearPreviousFacilityReports();
      await this.WriteFacilityReports();
      await this.ClearPreviousFacilityMetrics();
      await this.WriteFacilityMetrics();
      await this.ClearPreviousFacilityCountyRollups();
      await this.WriteFacilityCountyRollups();
      await this.CompleteFacilitySnapshotLoad();
      await this.CommitFacilitySnapshot();
      this.Status = 'SUCCEEDED';
    } catch (error) {
      await this.RollBackFacilitySnapshot();
      this.Status = 'FAILED';
      this.ErrorMessage = error instanceof Error ? error.message : String(error);
    }
  }

  private InitializeFacilityEvidence() {
    this.Status = 'RUNNING';
    this.SnapshotId = newId('LH-HCRIS-METRICS');
    this.FacilityReports = [];
    this.SourceAttestations = [];
    this.Metrics = [];
    this.CountyRollups = [];
  }

  private async StageFacilitySources() {
    if (this.RetainedSources) await this.ReadRetainedFacilitySourceIndex();
    else this.SelectLiveFacilitySourceSlices();
    for (this.Source of this.Sources) {
      if (this.RetainedSources) {
        await this.ReadRetainedFacilitySourceBytes();
        this.CheckRetainedFacilitySourceHash();
      } else {
        await this.ReadPublishedFacilitySourceBytes();
        await this.RetainPublishedFacilitySourceBytes();
      }
      this.ParsePublishedFacilitySource();
      this.SelectCurrentFacilityReports();
      this.RecordCurrentFacilitySource();
    }
  }

  private SelectLiveFacilitySourceSlices() {
    this.Sources = config.ofrStates.flatMap(state => [
      { state, facilityType: 'hospital', sourceUri: config.hcrisHospitalCostReportUri, objectKey: '', contentHash: '', bytes: 0 },
      { state, facilityType: 'snf', sourceUri: config.hcrisSnfCostReportUri, objectKey: '', contentHash: '', bytes: 0 },
    ]);
  }

  private async ReadRetainedFacilitySourceIndex() {
    this.Sources = (await this.client.query<SourceSlice>(
      `SELECT DISTINCT ON (suffix) upper(split_part(suffix, '-', 1)) AS state,
              split_part(split_part(suffix, '-', 2), '.', 1) AS "facilityType",
              object_key AS "objectKey", source.content_hash AS "contentHash", byte_length::int AS bytes,
              CASE WHEN suffix LIKE '%-hospital.json' THEN $2 ELSE $3 END AS "sourceUri"
       FROM bw_psa_meta.object_index source
       JOIN bw_ctl.load_history attempt USING (load_history_id)
       CROSS JOIN LATERAL (SELECT lower(substring(object_key FROM '[^/]+$')) AS suffix) file
       WHERE from_sys_id = 'CMS_HCRIS' AND source.load_class = 'REAL'
         AND attempt.load_class = 'REAL' AND attempt.status = 'SUCCEEDED'
         AND attempt.data_request_id = $1
         AND object_key ~* '^psa/CMS_HCRIS/REAL/[^/]+/(ky|fl)-(hospital|snf)[.]json$'
       ORDER BY suffix, attempt.completed_at DESC NULLS LAST, object_key DESC`,
      [HCRIS_REQUEST, config.hcrisHospitalCostReportUri, config.hcrisSnfCostReportUri],
    )).rows;
    if (this.Sources.length !== 4) throw new Error('Four successfully indexed HCRIS source objects are required.');
  }

  private async ReadRetainedFacilitySourceBytes() {
    if (!this.Source.objectKey) throw new Error('The retained HCRIS source key is missing.');
    this.SourceBytes = await psaStore.GetObject(this.Source.objectKey);
  }

  private CheckRetainedFacilitySourceHash() {
    if (this.SourceBytes.length !== this.Source.bytes || Sha256(this.SourceBytes) !== this.Source.contentHash) {
      throw new Error(`HCRIS retained bytes do not match the indexed hash for ${this.Source.state} ${this.Source.facilityType}.`);
    }
  }

  private async ReadPublishedFacilitySourceBytes() {
    if (!this.Source.sourceUri) throw new Error('A published HCRIS source URI is required.');
    this.SourceBytes = Buffer.from(JSON.stringify(
      await this.fetchFacilities(this.Source.sourceUri, this.Source.facilityType, this.Source.state),
    ));
  }

  private async RetainPublishedFacilitySourceBytes() {
    if (!this.SourceBytes.length) throw new Error('Cannot retain an empty HCRIS source.');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const key = `psa/CMS_HCRIS/REAL/${stamp}/${SafeObjectSegment(this.Source.state)}-${this.Source.facilityType}.json`;
    const object = await psaStore.PutObject(key, this.SourceBytes);
    this.Source.objectKey = object.objectKey;
    this.Source.contentHash = object.contentHash;
    this.Source.bytes = object.byteLength;
  }

  private ParsePublishedFacilitySource() {
    const raw = JSON.parse(this.SourceBytes.toString('utf8')) as Record<string, unknown>[];
    this.PublishedReports = ReadPublishedHcrisReports(raw, this.Source.facilityType);
    if (!this.PublishedReports.length || this.PublishedReports.some(row => row.state !== this.Source.state)) {
      throw new Error(`HCRIS source state did not reconcile for ${this.Source.state} ${this.Source.facilityType}.`);
    }
  }

  private SelectCurrentFacilityReports() {
    const reports = new Map<string, FacilityRow[]>();
    const undated = new Set<string>();
    this.UnusablePeriodCount = 0;
    for (const row of this.PublishedReports) {
      if (!row.ccn || !periodDate.test(row.fiscalStart) || !periodDate.test(row.fiscalEnd) || row.fiscalStart > row.fiscalEnd) {
        this.UnusablePeriodCount += 1;
        if (row.ccn) undated.add(row.ccn);
        continue;
      }
      const current = reports.get(row.ccn) ?? [];
      if (!current.length || row.fiscalEnd > current[0].fiscalEnd) reports.set(row.ccn, [row]);
      else if (row.fiscalEnd === current[0].fiscalEnd) current.push(row);
    }
    // A facility with an undated filing or conflicting latest dated filings
    // cannot establish a unique current period. Retain the bytes and account
    // for the withheld coverage explicitly instead of choosing arbitrarily.
    const distinctLatest = [...reports.values()].filter(group => !undated.has(group[0].ccn));
    const unambiguous = distinctLatest.filter(group => new Set(group.map(row => JSON.stringify(row))).size === 1);
    this.AmbiguousFacilityCount = distinctLatest.length - unambiguous.length;
    this.SelectedReports = unambiguous.map(([row]) => row);
    if (this.SelectedReports.length === 0) throw new Error(`No HCRIS current reports for ${this.Source.state} ${this.Source.facilityType}.`);
  }

  private RecordCurrentFacilitySource() {
    this.FacilityReports.push(...this.SelectedReports);
    this.SourceAttestations.push({ ...this.Source, rawRowCount: this.PublishedReports.length,
      facilityCount: this.SelectedReports.length, undatedRowCount: this.UnusablePeriodCount,
      ambiguousFacilityCount: this.AmbiguousFacilityCount });
  }

  private MeasureFacilityEvidence() {
    for (this.State of config.ofrStates) {
      this.MeasureStateFacilityMetrics();
      this.MeasureStateCountyRollups();
    }
    this.FacilityCount = this.FacilityReports.length;
    this.MetricCount = this.Metrics.length;
    this.CountyCount = this.CountyRollups.length;
  }

  private MeasureStateFacilityMetrics() {
    const rows = this.FacilityReports.filter(row => row.state === this.State);
    const margins = rows.map(row => HcrisTotalMargin(row.netIncome, row.netPatientRevenue, row.totalOtherIncome))
      .filter((margin): margin is number => margin !== null);
    const shares = rows.map(MedicaidDayShare).filter((share): share is number => share !== null);
    const uncompensated = rows.reduce((sum, row) => sum + (row.uncompensatedCare ?? 0), 0);
    const metric = (id: string, label: string, value: number, display: string, unit: string) => ({
      state_code: this.State, metric_id: id, metric_label: label, numeric_value: value, display_value: display, unit,
    });
    this.Metrics.push(metric('ofr-hcris-facility-count', 'Hospitals and nursing facilities with a selected cost report',
      rows.length, shown(rows.length), 'facilities'));
    if (margins.length) {
      const value = median(margins);
      const negative = margins.filter(margin => margin < 0).length;
      this.Metrics.push(metric('ofr-hcris-median-total-margin', 'Median total margin (Medicare cost-report basis)', value, pct(value), 'percent'),
        metric('ofr-hcris-negative-margin-count', 'Facilities with a negative margin in their most recent report', negative, shown(negative), 'facilities'));
    }
    if (shares.length) {
      const value = median(shares);
      this.Metrics.push(metric('ofr-hcris-median-medicaid-day-share', 'Median share of patient days billed to Medicaid (Title XIX)', value, pct(value), 'percent'));
    }
    this.Metrics.push(metric('ofr-hcris-total-uncompensated-care', 'Total unreimbursed and uncompensated care (Medicare cost-report basis)',
      uncompensated, `$${shown(uncompensated)}`, 'USD'));
  }

  private MeasureStateCountyRollups() {
    const groups = new Map<string, FacilityRow[]>();
    for (const row of this.FacilityReports) {
      if (row.state !== this.State || !row.county) continue;
      const group = groups.get(row.county) ?? [];
      group.push(row);
      groups.set(row.county, group);
    }
    const counties: County[] = [...groups].map(([county, rows]) => {
      const shares = rows.map(MedicaidDayShare).filter((share): share is number => share !== null);
      const beds = rows.flatMap(row => row.numberOfBeds === null ? [] : [row.numberOfBeds]);
      const uncompensated = rows.flatMap(row => row.uncompensatedCare === null ? [] : [row.uncompensatedCare]);
      return {
        state_code: this.State, county, facility_count: rows.length,
        low_margin_facility_count: rows.filter(row => {
          const margin = HcrisTotalMargin(row.netIncome, row.netPatientRevenue, row.totalOtherIncome);
          return margin !== null && margin < 0;
        }).length,
        total_beds: beds.length ? beds.reduce((total, value) => total + value, 0) : null,
        avg_medicaid_day_share: shares.length ? median(shares) : null,
        total_uncompensated_care: uncompensated.length ? uncompensated.reduce((total, value) => total + value, 0) : null,
      };
    });
    this.CountyRollups.push(...counties);
    // Publisher labels are not necessarily county identities. This published
    // metric is a source-group count, not the canonical county count.
    const groupCount = counties.filter(county => county.low_margin_facility_count > 0).length;
    this.Metrics.push({ state_code: this.State, metric_id: 'ofr-hcris-watchlist-county-count',
      metric_label: 'Reported county labels with at least one negative-margin facility',
      numeric_value: groupCount, display_value: shown(groupCount), unit: 'reported county labels' });
  }

  private async BeginFacilitySnapshot() {
    // ADR-003 T1 A1 L1 R1. One transaction publishes the complete HCRIS cohort.
    await this.client.query('BEGIN');
    this.TransactionIsOpen = true;
  }

  private async AcquireFacilitySnapshotLock() {
    if (!this.TransactionIsOpen) return;
    // architecture-record: T1 A1 L1 R1 ADR-003
    this.SnapshotLockIsHeld = (await this.client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0)) AS acquired', [HCRIS_REQUEST],
    )).rows[0]?.acquired === true;
    if (!this.SnapshotLockIsHeld) throw new Error('Another writer holds the HCRIS facility snapshot.');
  }

  private async OpenFacilitySnapshotLoad() {
    if (!this.SnapshotLockIsHeld) return;
    await InsertLoadHistory(this.client, { load_history_id: this.SnapshotId, data_request_id: HCRIS_REQUEST, started_at: new Date(),
      source_uri: HCRIS_ROLLUP_SOURCE, load_class: 'REAL' });
  }

  private async IndexFacilitySources() {
    if (!this.SnapshotLockIsHeld || this.RetainedSources) return;
    await this.client.query(
      `INSERT INTO bw_psa_meta.object_index (object_key,from_sys_id,load_history_id,load_class,content_hash,byte_length)
       SELECT "objectKey",$2,$3,'REAL',"contentHash",bytes FROM jsonb_to_recordset($1::jsonb)
         AS rows("objectKey" text,"contentHash" text,bytes bigint)`,
      [JSON.stringify(this.SourceAttestations), HCRIS_SYSTEM, this.SnapshotId],
    );
  }

  private async ClearPreviousFacilityReports() {
    if (!this.SnapshotLockIsHeld) return;
    await this.client.query(`DELETE FROM bw_dso.dso_facility_cost_report WHERE load_class='REAL'`);
  }

  private async WriteFacilityReports() {
    if (!this.SnapshotLockIsHeld || this.FacilityCount === 0) return;
    const result = await this.client.query(
      `INSERT INTO bw_dso.dso_facility_cost_report
       (ccn,facility_type,report_year,facility_name,state_code,county,number_of_beds,
        total_days_medicaid,total_days_all,net_patient_revenue,total_other_income,net_income,total_income,
        total_costs,total_assets,total_liabilities,total_fund_balances,cash_on_hand,uncompensated_care,
        from_sys_id,load_class,load_history_id)
       SELECT ccn,"facilityType","reportYear","facilityName",state,county,"numberOfBeds",
        "totalDaysMedicaid","totalDaysAll","netPatientRevenue","totalOtherIncome","netIncome","totalIncome",
        "totalCosts","totalAssets","totalLiabilities","totalFundBalances","cashOnHand","uncompensatedCare",$2,'REAL',$3
       FROM jsonb_to_recordset($1::jsonb) AS rows(ccn text,"facilityType" text,"reportYear" text,"facilityName" text,state text,county text,
        "numberOfBeds" numeric,"totalDaysMedicaid" numeric,"totalDaysAll" numeric,"netPatientRevenue" numeric,"totalOtherIncome" numeric,
        "netIncome" numeric,"totalIncome" numeric,"totalCosts" numeric,"totalAssets" numeric,"totalLiabilities" numeric,
        "totalFundBalances" numeric,"cashOnHand" numeric,"uncompensatedCare" numeric)`,
      [JSON.stringify(this.FacilityReports), HCRIS_SYSTEM, this.SnapshotId],
    );
    if (result.rowCount !== this.FacilityCount) throw new Error('HCRIS facility row count did not reconcile.');
  }

  private async ClearPreviousFacilityMetrics() {
    if (!this.SnapshotLockIsHeld) return;
    await this.client.query(`DELETE FROM bw_cube.cube_facility_distress_metric WHERE load_class='REAL'`);
  }

  private async WriteFacilityMetrics() {
    if (!this.SnapshotLockIsHeld || this.MetricCount === 0) return;
    const result = await this.client.query(
      `INSERT INTO bw_cube.cube_facility_distress_metric
       (metric_id,state_code,metric_label,numeric_value,display_value,unit,as_of_date,from_sys_id,load_class,load_history_id)
       SELECT metric_id,state_code,metric_label,numeric_value,display_value,unit,CURRENT_DATE,$2,'REAL',$3
       FROM jsonb_to_recordset($1::jsonb) AS metrics(metric_id text,state_code text,metric_label text,
        numeric_value numeric,display_value text,unit text)`,
      [JSON.stringify(this.Metrics), HCRIS_SYSTEM, this.SnapshotId],
    );
    if (result.rowCount !== this.MetricCount) throw new Error('HCRIS evidence metrics did not reconcile.');
  }

  private async ClearPreviousFacilityCountyRollups() {
    if (!this.SnapshotLockIsHeld) return;
    await this.client.query(`DELETE FROM bw_dso.dso_county_facility_rollup WHERE load_class='REAL'`);
  }

  private async WriteFacilityCountyRollups() {
    if (!this.SnapshotLockIsHeld || this.CountyCount === 0) return;
    const result = await this.client.query(
      `INSERT INTO bw_dso.dso_county_facility_rollup
       (state_code,county,facility_count,low_margin_facility_count,total_beds,avg_medicaid_day_share,total_uncompensated_care,
        from_sys_id,load_class,load_history_id)
       SELECT state_code,county,facility_count,low_margin_facility_count,total_beds,avg_medicaid_day_share,
        total_uncompensated_care,$2,'REAL',$3
       FROM jsonb_to_recordset($1::jsonb) AS counties(state_code text,county text,facility_count numeric,
        low_margin_facility_count numeric,total_beds numeric,avg_medicaid_day_share numeric,total_uncompensated_care numeric)`,
      [JSON.stringify(this.CountyRollups), HCRIS_SYSTEM, this.SnapshotId],
    );
    if (result.rowCount !== this.CountyCount) throw new Error('HCRIS county-group row count did not reconcile.');
  }

  private async CompleteFacilitySnapshotLoad() {
    if (!this.SnapshotLockIsHeld) return;
    await CompleteLoadHistory(this.client, this.SnapshotId, { status: 'SUCCEEDED', row_count: this.FacilityCount,
      as_of_date: new Date().toISOString().slice(0, 10), notes: JSON.stringify({
        selectionPolicy: HCRIS_SELECTION_POLICY,
        sources: this.SourceAttestations,
        selectedPeriods: this.FacilityReports.map(({ state, facilityType, ccn, fiscalStart, fiscalEnd }) =>
          ({ state, facilityType, ccn, fiscalStart, fiscalEnd })),
      } satisfies HcrisSnapshotAttestation),
    });
  }

  private async CommitFacilitySnapshot() {
    if (!this.SnapshotLockIsHeld) return;
    await this.client.query('COMMIT');
    this.TransactionIsOpen = false;
  }

  private async RollBackFacilitySnapshot() {
    if (!this.TransactionIsOpen) return;
    await this.client.query('ROLLBACK');
    this.TransactionIsOpen = false;
  }
}

function MedicaidDayShare(row: FacilityRow) {
  const { totalDaysMedicaid: medicaidDays, totalDaysAll: totalDays } = row;
  return medicaidDays !== null && totalDays !== null && totalDays > 0 && medicaidDays >= 0 && medicaidDays <= totalDays
    ? medicaidDays / totalDays : null;
}
