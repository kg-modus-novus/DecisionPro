// CodeXen-Container: v1 kind=object container=RetrieveAndLoadOwnershipNetwork owns=cms-ownership-evidence
import type pg from 'pg';
import { readFile } from 'node:fs/promises';
import { config } from '../config.js';
import { CompleteLoadHistory, InsertLoadHistory, newId } from '../atoms/LoadHistoryAtoms.js';
import { GovernedHttpClient, RedactCredentialedUri } from '../atoms/GovernedHttpClient.js';
import { psaStore } from '../psa/filesystemPsa.js';
import { SafeObjectSegment, IsoDateOrNull } from '../adapters/operationalPublicSources.js';
import { NormalizeOrgName } from '../atoms/OrgNameMatching.js';
import { HcrisTotalMargin } from '../atoms/HcrisFinancialMetrics.js';
import { HCRIS_REQUEST, HCRIS_ROLLUP_SOURCE, HCRIS_SELECTION_POLICY } from '../adapters/hcrisPublishedReports.js';

const OWNERSHIP_REQUEST = 'DR-REAL-CMS-OWNERSHIP';
const OWNERSHIP_SYSTEM = 'CMS_OWNERSHIP';

type FacilityType = 'hospital' | 'snf';
type OwnershipRow = {
  facilityNameRaw: string;
  ownerType: 'individual' | 'organization';
  ownerOrganizationName: string;
  roleText: string;
  percentageOwnership: string;
  associationDate: string | null;
  entityTypeFlags: Record<string, boolean>;
};

type OwnershipInput = Record<string, unknown>;
type MatchedOwnership = { ccn: string; state: string; facilityName: string; row: OwnershipRow };
type FacilityUniverse = Map<string, { ccn: string; state: string; facilityType: FacilityType; facilityName: string }>;
type ArchivedOwnershipSource = { objectKey: string; contentHash: string; byteLength: number };
type OwnershipStage = {
  facilityType: FacilityType;
  publisherUri: string;
  sourceLabel: 'publisher fetch' | 'governed PSA replay';
  publisherRowCount: number;
  matchedFacilities: number;
  matched: MatchedOwnership[];
  object: ArchivedOwnershipSource;
  loadHistoryId: string;
};
const INITIAL_OWNERSHIP_STAGE: OwnershipStage = {
  facilityType: 'hospital', publisherUri: '', sourceLabel: 'publisher fetch', publisherRowCount: 0,
  matchedFacilities: 0, matched: [], object: { objectKey: '', contentHash: '', byteLength: 0 }, loadHistoryId: '',
};
type OwnershipSourceAccess = {
  fetchPage(uri: string): Promise<OwnershipInput[]>;
  readCached(path: string): Promise<string>;
  retain(objectKey: string, bytes: Buffer): Promise<ArchivedOwnershipSource>;
};

function CreateOwnershipSourceAccess(): OwnershipSourceAccess {
  const http = new GovernedHttpClient({ requestCeiling: 60 });
  return {
    fetchPage: async uri => (await http.FetchJson<OwnershipInput[]>(uri)).json,
    readCached: path => readFile(path, 'utf8'),
    retain: (objectKey, bytes) => psaStore.PutObject(objectKey, bytes),
  };
}

const shown = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 0 });

/** Case-insensitive field lookup, matching the pattern proven in OFR-04. */
function field(row: Record<string, unknown>, ...names: string[]): string {
  const lower = new Map(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]));
  for (const name of names) {
    const value = lower.get(name.toLowerCase());
    if (value != null && String(value).trim()) return String(value).trim();
  }
  return '';
}

const YES_FLAGS = [
  ['CORPORATION - OWNER', 'corporation'], ['LLC - OWNER', 'llc'],
  ['HOLDING COMPANY - OWNER', 'holdingCompany'], ['INVESTMENT FIRM - OWNER', 'investmentFirm'],
  ['FOR PROFIT - OWNER', 'forProfit'], ['NON PROFIT - OWNER', 'nonProfit'],
  ['PRIVATE EQUITY COMPANY - OWNER', 'privateEquity'], ['REIT - OWNER', 'reit'],
  ['CHAIN HOME OFFICE - OWNER', 'chainHomeOffice'],
] as const;

/**
 * Business Action: RetrieveAndLoadOwnershipNetwork
 * OFR-05. State-neutral (KY+FL) CMS ownership network for Hospital + SNF
 * facilities already known from OFR-04. Never reads an individual owner's
 * name or personal address into any table — only organization-level owner
 * facts and an owner_type flag. The full raw publisher file is retained in
 * PSA with a content hash for audit.
 */
export class RetrieveAndLoadOwnershipNetwork {
  Status: 'INITIAL' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' = 'INITIAL';
  ErrorMessage = '';
  OwnershipRowCount = 0;
  ChainCount = 0;
  MetricCount = 0;
  MatchedFacilityCount = 0;
  private OwnershipSources: OwnershipStage[] = [];
  private OwnershipSource = INITIAL_OWNERSHIP_STAGE;
  private StoredOwnershipInterestCount = 0;
  private CachedOwnershipFiles: Partial<Record<FacilityType, string>> = {};
  private OwnershipUniverse: FacilityUniverse = new Map();

  constructor(private readonly client: pg.PoolClient, private readonly SourceAccess = CreateOwnershipSourceAccess()) {}

  private async fetchAllPages(uri: string): Promise<Array<Record<string, unknown>>> {
    const pageSize = 6500;
    const out: OwnershipInput[] = [];
    for (let offset = 0, page = 1; page <= 20; offset += pageSize, page += 1) {
      const params = new URLSearchParams({ size: String(pageSize), offset: String(offset) });
      const records = await this.SourceAccess.fetchPage(`${uri}?${params.toString()}`);
      if (!Array.isArray(records) || records.some(row => row === null || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error('CMS ownership returned invalid records.');
      }
      out.push(...records);
      if (records.length < pageSize) return out;
    }
    throw new Error('CMS ownership reached its page ceiling before the end of the publisher file.');
  }

  private async ReadOwnershipFacilityUniverse() {
    if (!this.OwnershipSnapshotLockIsHeld || !this.HcrisSnapshotId) return;
    const rows = await this.client.query<{ ccn: string; facility_type: FacilityType; state_code: string; facility_name: string }>(
      `SELECT DISTINCT ccn, facility_type, state_code, facility_name FROM bw_dso.dso_facility_cost_report
       WHERE load_class='REAL' AND load_history_id=$1`,
      [this.HcrisSnapshotId],
    );
    this.OwnershipUniverse = new Map();
    for (const row of rows.rows) {
      const key = `${row.facility_type}|${NormalizeOrgName(row.facility_name)}`;
      if (!this.OwnershipUniverse.has(key)) this.OwnershipUniverse.set(key, { ccn: row.ccn, state: row.state_code, facilityType: row.facility_type, facilityName: row.facility_name });
    }
    if (!this.OwnershipUniverse.size) throw new Error('OFR-05 requires its succeeded HCRIS facility snapshot.');
  }

  private parseRow(raw: Record<string, unknown>): OwnershipRow {
    const isIndividual = /^i/i.test(field(raw, 'TYPE - OWNER'));
    const flags: Record<string, boolean> = {};
    for (const [column, key] of YES_FLAGS) flags[key] = /^y/i.test(field(raw, column));
    return {
      facilityNameRaw: field(raw, 'ORGANIZATION NAME'),
      ownerType: isIndividual ? 'individual' : 'organization',
      ownerOrganizationName: isIndividual ? '' : field(raw, 'ORGANIZATION NAME - OWNER'),
      roleText: field(raw, 'ROLE TEXT - OWNER'),
      percentageOwnership: field(raw, 'PERCENTAGE OWNERSHIP'),
      associationDate: IsoDateOrNull(field(raw, 'ASSOCIATION DATE - OWNER')),
      entityTypeFlags: flags,
    };
  }

  private async writeOwnershipRows(facilityType: FacilityType, matched: MatchedOwnership[], fromSysId: string, loadHistoryId: string) {
    if (!this.OwnershipSnapshotLockIsHeld || !matched.length) return 0;
    let written = 0;
    const BATCH = 300;
    const COLUMNS_PER_ROW = 10;
    for (let i = 0; i < matched.length; i += BATCH) {
      const batch = matched.slice(i, i + BATCH);
      const values: unknown[] = [];
      const placeholders = batch.map((m, position) => {
        const base = position * COLUMNS_PER_ROW;
        values.push(
          m.ccn, facilityType, m.state, m.facilityName, m.row.ownerType, m.row.ownerOrganizationName,
          m.row.roleText, m.row.percentageOwnership, m.row.associationDate, JSON.stringify(m.row.entityTypeFlags),
        );
        return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9}::date,$${base + 10}::jsonb,'${fromSysId}','REAL','${loadHistoryId}')`;
      });
      const inserted = await this.client.query(
        `INSERT INTO bw_dso.dso_ownership_interest
         (ccn,facility_type,state_code,facility_name,owner_type,owner_organization_name,role_text,percentage_ownership,association_date,entity_type_flags,from_sys_id,load_class,load_history_id)
         VALUES ${placeholders.join(',')}
         ON CONFLICT (ccn, facility_type, owner_organization_name, role_text, association_date, load_class, load_history_id) DO NOTHING`,
        values,
      );
      written += inserted.rowCount ?? 0;
    }
    if (written === 0) throw new Error(`No ${facilityType} ownership interests could be stored.`);
    this.OwnershipRowCount += written;
    return written;
  }

  private async addMetric(state: string, fromSysId: string, loadHistoryId: string, metricId: string, label: string, value: number, display: string, unit: string) {
    await this.client.query(
      `INSERT INTO bw_cube.cube_ownership_metric
       (metric_id,state_code,metric_label,numeric_value,display_value,unit,as_of_date,from_sys_id,load_class,load_history_id)
       VALUES ($1,$2,$3,$4,$5,$6,CURRENT_DATE,$7,'REAL',$8)`,
      [metricId, state, label, value, display, unit, fromSysId, loadHistoryId],
    );
    this.MetricCount += 1;
  }

  private HcrisSnapshotId = '';
  private ChainLoadHistoryId = '';
  private OwnershipSourceLoadIds: string[] = [];
  private OwnershipTransactionIsOpen = false;
  private OwnershipSnapshotLockIsHeld = false;

  async RebuildHcrisChainEvidence() {
    if (this.Status !== 'INITIAL') return;
    this.Status = 'RUNNING';
    this.ChainLoadHistoryId = newId('LH-OWNERSHIP-HCRIS');
    try {
      await this.BeginOwnershipChainSnapshot();
      await this.AcquireOwnershipChainSnapshot();
      await this.ReadHcrisChainSourceSnapshot();
      await this.ReadOwnershipChainSourceSnapshots();
      await this.OpenOwnershipChainSnapshot();
      await this.ClearPreviousOwnershipChains();
      for (const state of config.ofrStates) {
        this.StageOwnershipChainSlice(state, OWNERSHIP_SYSTEM, this.ChainLoadHistoryId);
        await this.DeriveOwnershipChains();
      }
      await this.CompleteOwnershipChainSnapshot();
      await this.CommitOwnershipChainSnapshot();
      this.Status = 'SUCCEEDED';
    } catch (error) {
      await this.RollBackOwnershipChainSnapshot();
      this.Status = 'FAILED';
      this.ErrorMessage = error instanceof Error ? error.message : String(error);
    }
  }

  private async BeginOwnershipChainSnapshot() {
    // architecture-record: T1 A1 L1 R1 ADR-003
    await this.client.query('BEGIN');
    this.OwnershipTransactionIsOpen = true;
  }

  private async AcquireOwnershipChainSnapshot() {
    if (!this.OwnershipTransactionIsOpen) return;
    // architecture-record: T1 A1 L1 R1 ADR-003
    const result = await this.client.query<{ ownership: boolean; hcris: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ownership, pg_try_advisory_xact_lock(hashtextextended($2,0)) AS hcris',
      [OWNERSHIP_REQUEST, HCRIS_REQUEST],
    );
    this.OwnershipSnapshotLockIsHeld = result.rows[0]?.ownership === true && result.rows[0]?.hcris === true;
    if (!this.OwnershipSnapshotLockIsHeld) throw new Error('Ownership or HCRIS evidence is already being refreshed.');
  }

  private async ReadHcrisChainSourceSnapshot() {
    if (!this.OwnershipSnapshotLockIsHeld) return;
    this.HcrisSnapshotId = (await this.client.query<{ load_history_id: string }>(
      `SELECT load_history_id FROM bw_ctl.load_history
       WHERE load_class='REAL' AND status='SUCCEEDED' AND data_request_id=$1 AND source_uri=$2 AND notes LIKE $3
       ORDER BY completed_at DESC NULLS LAST, load_history_id DESC LIMIT 1`,
      [HCRIS_REQUEST, HCRIS_ROLLUP_SOURCE, `%${HCRIS_SELECTION_POLICY}%`],
    )).rows[0]?.load_history_id ?? '';
    if (!this.HcrisSnapshotId) throw new Error('No succeeded HCRIS source snapshot is available.');
  }

  private async ReadOwnershipChainSourceSnapshots() {
    if (!this.OwnershipSnapshotLockIsHeld) return;
    this.OwnershipSourceLoadIds = (await this.client.query<{ load_history_id: string }>(
      `SELECT DISTINCT interest.load_history_id
       FROM bw_dso.dso_ownership_interest interest JOIN bw_ctl.load_history attempt USING (load_history_id)
       WHERE interest.load_class='REAL' AND attempt.load_class='REAL' AND attempt.status='SUCCEEDED'
         AND attempt.data_request_id=$1
         AND EXISTS (SELECT 1 FROM bw_psa_meta.object_index source
           WHERE source.load_history_id=interest.load_history_id AND source.load_class='REAL' AND source.content_hash IS NOT NULL)`,
      [OWNERSHIP_REQUEST],
    )).rows.map(row => row.load_history_id);
    if (this.OwnershipSourceLoadIds.length !== 2) throw new Error('Both successfully attested CMS ownership source slices are required.');
  }

  private async OpenOwnershipChainSnapshot() {
    if (!this.OwnershipSnapshotLockIsHeld) return;
    await InsertLoadHistory(this.client, { load_history_id: this.ChainLoadHistoryId, data_request_id: OWNERSHIP_REQUEST, started_at: new Date(),
      source_uri: 'CMS ownership PUFs and selected HCRIS reports — chain rollups', load_class: 'REAL' });
  }

  private async ClearPreviousOwnershipChains() {
    if (!this.OwnershipSnapshotLockIsHeld) return;
    await this.client.query(`DELETE FROM bw_dso.dso_ownership_chain_rollup WHERE load_class='REAL'`);
  }

  private async CompleteOwnershipChainSnapshot() {
    if (!this.OwnershipSnapshotLockIsHeld) return;
    await CompleteLoadHistory(this.client, this.ChainLoadHistoryId, { status: 'SUCCEEDED', row_count: this.ChainCount,
      as_of_date: new Date().toISOString().slice(0, 10), notes: JSON.stringify({
        sourceLoadIds: this.OwnershipSourceLoadIds, hcrisSnapshotId: this.HcrisSnapshotId,
      }),
    });
  }

  private async CommitOwnershipChainSnapshot() {
    if (!this.OwnershipSnapshotLockIsHeld) return;
    await this.client.query('COMMIT');
    this.OwnershipTransactionIsOpen = false;
    this.OwnershipSnapshotLockIsHeld = false;
  }

  private async RollBackOwnershipChainSnapshot() {
    if (!this.OwnershipTransactionIsOpen) return;
    await this.client.query('ROLLBACK');
    this.OwnershipTransactionIsOpen = false;
    this.OwnershipSnapshotLockIsHeld = false;
  }

  private OwnershipChainState = '';
  private OwnershipChainSystem = '';
  private OwnershipChainLoadId = '';
  private OwnershipChainInputs: { owner_organization_name: string; ccn: string; facility_type: FacilityType;
    number_of_beds: string | null; net_income: string | null; net_patient_revenue: string | null; total_other_income: string | null }[] = [];
  private OwnershipChainRows: { owner_organization_name: string; facility_count: number; total_beds: number | null; avg_total_margin: number | null }[] = [];

  // Per-state staging boundary used by the existing full load and the
  // retained-evidence refresh. Both use the same parameterless domain atoms.
  private StageOwnershipChainSlice(state: string, fromSysId: string, loadHistoryId: string) {
    this.OwnershipChainState = state;
    this.OwnershipChainSystem = fromSysId;
    this.OwnershipChainLoadId = loadHistoryId;
    this.OwnershipChainInputs = [];
    this.OwnershipChainRows = [];
  }

  private async DeriveOwnershipChains() {
    await this.ReadTypedOwnershipChainMembers();
    this.MeasureOwnershipChainReports();
    await this.WriteOwnershipChainReports();
    this.ChainCount += this.OwnershipChainRows.length;
  }

  private async ReadTypedOwnershipChainMembers() {
    if (!this.OwnershipChainState || !this.HcrisSnapshotId) return;
    this.OwnershipChainInputs = (await this.client.query<typeof this.OwnershipChainInputs[number]>(
      `WITH members AS (
        SELECT DISTINCT i.owner_organization_name, i.ccn, i.facility_type
        FROM bw_dso.dso_ownership_interest i JOIN bw_ctl.load_history attempt USING (load_history_id)
        WHERE i.load_class='REAL' AND attempt.load_class='REAL' AND attempt.status='SUCCEEDED'
          AND i.state_code=$1 AND i.owner_type='organization' AND i.owner_organization_name <> ''
          AND ($2::text[] IS NULL OR i.load_history_id=ANY($2::text[]))
       )
       SELECT m.owner_organization_name, m.ccn, m.facility_type, h.number_of_beds::text,
          h.net_income::text, h.net_patient_revenue::text, h.total_other_income::text
       FROM members m LEFT JOIN bw_dso.dso_facility_cost_report h
         ON (h.state_code,h.ccn,h.facility_type)=($1,m.ccn,m.facility_type)
         AND h.load_class='REAL' AND ($3::text IS NULL OR h.load_history_id=$3)`,
      [this.OwnershipChainState, this.OwnershipSourceLoadIds.length ? this.OwnershipSourceLoadIds : null, this.HcrisSnapshotId || null],
    )).rows;
  }

  private MeasureOwnershipChainReports() {
    const groups = new Map<string, typeof this.OwnershipChainInputs>();
    for (const row of this.OwnershipChainInputs) {
      const group = groups.get(row.owner_organization_name) ?? [];
      group.push(row);
      groups.set(row.owner_organization_name, group);
    }
    this.OwnershipChainRows = [...groups].filter(([, facilities]) => facilities.length > 1).map(([ownerName, chain]) => {
      const reportedBeds = chain.flatMap(row => row.number_of_beds === null ? [] : [Number(row.number_of_beds)]);
      const margins = chain.map(row => HcrisTotalMargin(
        NumberOrNull(row.net_income), NumberOrNull(row.net_patient_revenue), NumberOrNull(row.total_other_income),
      )).filter((margin): margin is number => margin !== null);
      return { owner_organization_name: ownerName, facility_count: chain.length,
        total_beds: reportedBeds.length ? reportedBeds.reduce((sum, beds) => sum + beds, 0) : null,
        avg_total_margin: margins.length ? margins.reduce((sum, margin) => sum + margin, 0) / margins.length : null };
    });
  }

  private async WriteOwnershipChainReports() {
    if (!this.OwnershipChainLoadId || !this.OwnershipChainRows.length) return;
    const result = await this.client.query(
      `INSERT INTO bw_dso.dso_ownership_chain_rollup
       (state_code,owner_organization_name,facility_count,total_beds,avg_total_margin,from_sys_id,load_class,load_history_id)
       SELECT $2,owner_organization_name,facility_count,total_beds,avg_total_margin,$3,'REAL',$4
       FROM jsonb_to_recordset($1::jsonb) AS rows(owner_organization_name text,facility_count numeric,total_beds numeric,avg_total_margin numeric)`,
      [JSON.stringify(this.OwnershipChainRows), this.OwnershipChainState, this.OwnershipChainSystem, this.OwnershipChainLoadId],
    );
    if (result.rowCount !== this.OwnershipChainRows.length) throw new Error('Ownership chain values did not reconcile.');
  }

  private async computeChainsAndMetrics(state: string, fromSysId: string, loadHistoryId: string) {
    this.StageOwnershipChainSlice(state, fromSysId, loadHistoryId);
    await this.DeriveOwnershipChains();
    const chainCount = this.OwnershipChainRows.length;
    await this.addMetric(state, fromSysId, loadHistoryId, 'ofr-ownership-chain-count', 'Owner organizations controlling more than one loaded facility', chainCount, shown(chainCount), 'chains');

    const recentCutoff = new Date();
    recentCutoff.setMonth(recentCutoff.getMonth() - 12);
    const churn = await this.client.query<{ c: string }>(
      `SELECT COUNT(DISTINCT ccn)::int AS c FROM bw_dso.dso_ownership_interest
       WHERE load_class='REAL' AND state_code=$1 AND association_date >= $2`,
      [state, recentCutoff.toISOString().slice(0, 10)],
    );
    await this.addMetric(state, fromSysId, loadHistoryId, 'ofr-ownership-recent-churn-count', 'Facilities with an owner association recorded in the last 12 months (review candidates)', Number(churn.rows[0]?.c || 0), shown(Number(churn.rows[0]?.c || 0)), 'facilities');
  }

  async Run(cachedFiles?: Partial<Record<FacilityType, string>>) {
    if (this.Status !== 'INITIAL') return;
    this.Status = 'RUNNING';
    this.CachedOwnershipFiles = cachedFiles ?? {};
    try {
      this.RequireCompleteCachedFilePair();
      await this.BeginOwnershipChainSnapshot();
      await this.AcquireOwnershipChainSnapshot();
      await this.ReadHcrisChainSourceSnapshot();
      await this.ReadOwnershipFacilityUniverse();
      await this.StageOwnershipInputs();
      await this.ClearPreviousOwnershipInterests();
      await this.ClearPreviousOwnershipChains();
      await this.ClearPreviousOwnershipMetrics();
      await this.WriteStagedOwnershipSources();
      await this.OpenOwnershipMetricsLoad();
      for (const state of config.ofrStates) {
        await this.computeChainsAndMetrics(state, OWNERSHIP_SYSTEM, this.ChainLoadHistoryId);
      }
      await this.CompleteOwnershipMetricsLoad();
      await this.CommitOwnershipChainSnapshot();
      this.Status = 'SUCCEEDED';
    } catch (error) {
      await this.RollBackOwnershipChainSnapshot();
      this.Status = 'FAILED';
      this.ErrorMessage = RedactCredentialedUri(error instanceof Error ? error.message : String(error));
    }
  }

  private RequireCompleteCachedFilePair() {
    if (Boolean(this.CachedOwnershipFiles.hospital) !== Boolean(this.CachedOwnershipFiles.snf)) {
      throw new Error('Cached CMS ownership replay requires both hospital and nursing facility files.');
    }
  }

  private async StageOwnershipInputs() {
    if (!this.OwnershipSnapshotLockIsHeld) return;
    this.OwnershipSources = [];
    for (const [facilityType, publisherUri] of [
      ['hospital', config.cmsOwnershipHospitalUri], ['snf', config.cmsOwnershipSnfUri],
    ] as const) {
      const cachedPath = this.CachedOwnershipFiles[facilityType];
      const source = cachedPath
        ? await this.ReadCachedOwnershipSource(facilityType, cachedPath)
        : await this.fetchAllPages(publisherUri);
      const matched = this.MatchOwnershipInterests(facilityType, source);
      if (!config.ofrStates.every(state => matched.some(row => row.state === state))) {
        throw new Error(`The ${facilityType} ownership file did not match facilities in both Kentucky and Florida.`);
      }
      const loadHistoryId = newId('LH-OWNERSHIP');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const object = await this.SourceAccess.retain(
        `psa/CMS_OWNERSHIP/REAL/${stamp}-${loadHistoryId}/${SafeObjectSegment(facilityType)}-all-owners.json`,
        Buffer.from(JSON.stringify(source)),
      );
      this.OwnershipSources.push({
        facilityType, publisherUri, sourceLabel: cachedPath ? 'governed PSA replay' : 'publisher fetch',
        publisherRowCount: source.length,
        matchedFacilities: new Set(matched.map(row => `${row.state}/${row.ccn}`)).size, matched, object, loadHistoryId,
      });
    }
  }

  private async ReadCachedOwnershipSource(facilityType: FacilityType, filePath: string) {
    const bytes = await this.SourceAccess.readCached(filePath);
    try {
      const source: unknown = JSON.parse(bytes);
      if (!Array.isArray(source) || source.some(row => row === null || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error();
      }
      return source as OwnershipInput[];
    } catch {
      throw new Error(`The retained ${facilityType} ownership file does not contain valid CMS records.`);
    }
  }

  private MatchOwnershipInterests(facilityType: FacilityType, source: OwnershipInput[]) {
    const matched: MatchedOwnership[] = [];
    for (const raw of source) {
      const row = this.parseRow(raw);
      if (!row.facilityNameRaw) continue;
      const facility = this.OwnershipUniverse.get(`${facilityType}|${NormalizeOrgName(row.facilityNameRaw)}`);
      if (facility) matched.push({ ccn: facility.ccn, state: facility.state, facilityName: facility.facilityName, row });
    }
    return matched;
  }

  private async ClearPreviousOwnershipInterests() {
    if (!this.OwnershipSnapshotLockIsHeld || this.OwnershipSources.length !== 2) return;
    await this.client.query(`DELETE FROM bw_dso.dso_ownership_interest WHERE load_class='REAL'`);
  }

  private async ClearPreviousOwnershipMetrics() {
    if (!this.OwnershipSnapshotLockIsHeld || this.OwnershipSources.length !== 2) return;
    await this.client.query(`DELETE FROM bw_cube.cube_ownership_metric WHERE load_class='REAL'`);
  }

  private async WriteStagedOwnershipSources() {
    if (!this.OwnershipSnapshotLockIsHeld || this.OwnershipSources.length !== 2) return;
    for (this.OwnershipSource of this.OwnershipSources) {
      await this.OpenStagedOwnershipSourceLoad();
      await this.IndexStagedOwnershipSource();
      await this.StoreStagedOwnershipInterests();
      await this.CompleteStagedOwnershipSourceLoad();
      this.RecordCompletedOwnershipSource();
    }
  }

  private async OpenStagedOwnershipSourceLoad() {
    if (!this.OwnershipSnapshotLockIsHeld || !this.OwnershipSource.loadHistoryId) return;
    await InsertLoadHistory(this.client, {
      load_history_id: this.OwnershipSource.loadHistoryId, data_request_id: OWNERSHIP_REQUEST, started_at: new Date(),
      source_uri: `${this.OwnershipSource.publisherUri} (facilityType=${this.OwnershipSource.facilityType}; ${this.OwnershipSource.sourceLabel})`,
      load_class: 'REAL',
    });
  }

  private async IndexStagedOwnershipSource() {
    if (!this.OwnershipSnapshotLockIsHeld || !this.OwnershipSource.object.objectKey) return;
    await this.client.query(
      `INSERT INTO bw_psa_meta.object_index (object_key,from_sys_id,load_history_id,load_class,content_hash,byte_length)
       VALUES ($1,$2,$3,'REAL',$4,$5)`,
      [this.OwnershipSource.object.objectKey, OWNERSHIP_SYSTEM, this.OwnershipSource.loadHistoryId,
        this.OwnershipSource.object.contentHash, this.OwnershipSource.object.byteLength],
    );
  }

  private async StoreStagedOwnershipInterests() {
    if (!this.OwnershipSnapshotLockIsHeld) return;
    this.StoredOwnershipInterestCount = await this.writeOwnershipRows(
      this.OwnershipSource.facilityType, this.OwnershipSource.matched, OWNERSHIP_SYSTEM, this.OwnershipSource.loadHistoryId,
    );
  }

  private async CompleteStagedOwnershipSourceLoad() {
    if (!this.OwnershipSnapshotLockIsHeld || this.StoredOwnershipInterestCount === 0) return;
    await CompleteLoadHistory(this.client, this.OwnershipSource.loadHistoryId, {
      status: 'SUCCEEDED', row_count: this.StoredOwnershipInterestCount, content_hash: this.OwnershipSource.object.contentHash,
      as_of_date: new Date().toISOString().slice(0, 10),
      notes: `${this.OwnershipSource.publisherRowCount} national rows via ${this.OwnershipSource.sourceLabel}; ${this.StoredOwnershipInterestCount} interests stored for ${this.OwnershipSource.matchedFacilities} KY/FL facilities.`,
    });
  }

  private RecordCompletedOwnershipSource() {
    this.OwnershipSourceLoadIds.push(this.OwnershipSource.loadHistoryId);
    this.MatchedFacilityCount += this.OwnershipSource.matchedFacilities;
  }

  private async OpenOwnershipMetricsLoad() {
    if (!this.OwnershipSnapshotLockIsHeld || this.OwnershipSourceLoadIds.length !== 2) return;
    this.ChainLoadHistoryId = newId('LH-OWNERSHIP-METRICS');
    await InsertLoadHistory(this.client, {
      load_history_id: this.ChainLoadHistoryId, data_request_id: OWNERSHIP_REQUEST, started_at: new Date(),
      source_uri: 'CMS ownership PUFs — computed chain rollups and metrics', load_class: 'REAL',
    });
  }

  private async CompleteOwnershipMetricsLoad() {
    if (!this.OwnershipSnapshotLockIsHeld || !this.ChainLoadHistoryId) return;
    await CompleteLoadHistory(this.client, this.ChainLoadHistoryId, {
      status: 'SUCCEEDED', row_count: this.MetricCount, as_of_date: new Date().toISOString().slice(0, 10),
      notes: JSON.stringify({ chainCount: this.ChainCount, sourceLoadIds: this.OwnershipSourceLoadIds, hcrisSnapshotId: this.HcrisSnapshotId }),
    });
  }
}

function NumberOrNull(value: string | null) {
  return value === null ? null : Number(value);
}
