import type pg from 'pg';
import { readPublicEfficiencySourceUris } from './efficiencyPublisherCitations.js';

export type FunctionRow = { state: string; functionCode: string; year: number; measure: string; amount: number };
export type PopulationRow = { state: string; year: number; population: number };
export type NeedRow = { state: string; year: number; driverCode: string; value: number };
export type PriceRow = { year: number; indexCode: string; indexValue: number };
export type AuditRow = {
  state: string; ein: string; year: number; aln: string; ref: string; repeated: boolean; priorRef: string;
  reportId: string; requirementCode: string;
};
export const WITHHELD = 'WITHHELD' as const;
export type Withheld = typeof WITHHELD;

export type SpendingRow = {
  state: string; agencyCode: string; fiscalYear: number; fiscalMonth: number; objectClass: string;
  amount: number; paymentCount: number; lastWeekAmount: number | Withheld; lastWeekCount: number | Withheld;
};
export type BandRow = {
  state: string; agencyCode: string; fiscalYear: number; lower: number; upper: number; paymentCount: number;
  grain: 'purchase-order' | 'payment-posting';
};
export type ContractRow = {
  state: string; contractId: string; version: string; agencyCode: string; procurementMethod: string;
  authority: string; amendmentNumber: number | Withheld; renewalNumber: number | Withheld;
  startDate: string; endDate: string;
};

export type SourceEvidence = {
  loadId: string; uri: string; date: string; rowCount: number;
  publicationUris?: readonly string[];
  objects: { id: string; hash: string }[];
};

export type EvidenceRow<T> = T & { evidence: SourceEvidence };

type ScreenInputs = {
  functions: FunctionRow;
  population: PopulationRow;
  needs: NeedRow;
  prices: PriceRow;
  audits: AuditRow;
  spending: SpendingRow;
  bands: BandRow;
  contracts: ContractRow;
};

export type EfficiencyInputs = { [K in keyof ScreenInputs]: EvidenceRow<ScreenInputs[K]>[] } & {
  succeededRequests: string[];
  sourceLoadIds: string[];
};

const projections = {
  functions: ['dso_state_function_year', `state_code AS state, function_code AS "functionCode", year, measure, amount`],
  population: ['dso_state_population_year', `state_code AS state, year, population`],
  needs: ['dso_state_need_year', `state_code AS state, year, driver_code AS "driverCode", value`],
  prices: ['dso_price_index_year', `year, index_code AS "indexCode", index_value AS "indexValue"`],
  audits: ['dso_single_audit_finding', `state_code AS state, auditee_ein AS ein, audit_year AS year, aln,
    finding_ref AS ref, COALESCE(repeat_flag, false) AS repeated, COALESCE(prior_finding_ref, '') AS "priorRef",
    COALESCE(to_jsonb(source_row)->>'report_id', '') AS "reportId",
    COALESCE(to_jsonb(source_row)->>'requirement_code', '') AS "requirementCode"`],
  spending: ['dso_state_spending_month', `state_code AS state, agency_code AS "agencyCode", fiscal_year AS "fiscalYear",
    fiscal_month AS "fiscalMonth", object_class AS "objectClass", amount, payment_count AS "paymentCount",
    COALESCE(to_jsonb(last_week_amount), '"WITHHELD"'::jsonb) AS "lastWeekAmount",
    COALESCE(NULLIF(to_jsonb(source_row)->'last_week_payment_count', 'null'::jsonb), '"WITHHELD"'::jsonb) AS "lastWeekCount"`],
  bands: ['dso_state_payment_band_year', `state_code AS state, agency_code AS "agencyCode", fiscal_year AS "fiscalYear",
    band_lower AS lower, band_upper AS upper, payment_count AS "paymentCount",
    'payment-posting' AS grain`],
  contracts: ['dso_state_contract_version', `state_code AS state, contract_id AS "contractId", version,
    COALESCE(agency_code, '') AS "agencyCode", COALESCE(procurement_method, '') AS "procurementMethod",
    COALESCE(to_jsonb(source_row)->>'procurement_authority', '') AS authority,
    COALESCE(to_jsonb(amendment_number), '"WITHHELD"'::jsonb) AS "amendmentNumber",
    COALESCE(to_jsonb(renewal_number), '"WITHHELD"'::jsonb) AS "renewalNumber",
    COALESCE(start_date::text, '') AS "startDate", COALESCE(end_date::text, '') AS "endDate"`],
} satisfies Record<keyof ScreenInputs, [string, string]>;

/** Warehouse authority (ADR-002 A1, D9). Read the latest succeeded REAL copy per
 * source request and identify missing source inputs under one statement snapshot.
 */
export async function readEfficiencyCandidateInputs(
  client: Pick<pg.PoolClient, 'query'>,
  tables: (keyof ScreenInputs)[],
): Promise<EfficiencyInputs> {
  const selections = tables.map(key => {
    const [table, columns] = projections[key];
    return `SELECT '${key}' AS kind, to_jsonb(rows) AS item FROM (
      SELECT ${columns}, source_row.load_history_id AS "loadId"
      FROM bw_dso.${table} source_row JOIN latest USING (load_history_id)
      ${key === 'functions' ? "WHERE measure IN ('expenditure', 'fte')" : ''}
    ) rows`;
  });
  const result = await client.query<{
    payload: Partial<{ [K in keyof ScreenInputs]: (ScreenInputs[K] & { loadId: string })[] }>;
    evidence: Record<string, SourceEvidence & { requestId?: string }>;
    succeeded_requests: string[];
  }>(`
    WITH latest AS (
      SELECT DISTINCT ON (data_request_id) data_request_id, load_history_id, source_uri, as_of_date, row_count
        FROM bw_ctl.load_history
        WHERE status = 'SUCCEEDED' AND load_class = 'REAL'
        ORDER BY data_request_id, completed_at DESC NULLS LAST, load_history_id DESC
    ),
    records AS (${selections.join(' UNION ALL ')}),
    evidence AS (
      SELECT latest.load_history_id, jsonb_build_object(
        'loadId', latest.load_history_id, 'requestId', latest.data_request_id, 'uri', latest.source_uri, 'date', COALESCE(latest.as_of_date::text, ''),
        'rowCount', latest.row_count, 'objects', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', object_key, 'hash', content_hash) ORDER BY object_key)
          FROM bw_psa_meta.object_index objects WHERE objects.load_history_id = latest.load_history_id
            AND objects.load_class = 'REAL'
        ), '[]'::jsonb)) AS source
      FROM latest WHERE EXISTS (SELECT 1 FROM records WHERE item->>'loadId' = latest.load_history_id)
    ),
    by_kind AS (
      SELECT kind, jsonb_agg(item) AS items FROM records GROUP BY kind
    )
    SELECT (SELECT COALESCE(jsonb_object_agg(kind, items), '{}'::jsonb) FROM by_kind) AS payload,
           (SELECT COALESCE(jsonb_object_agg(load_history_id, source), '{}'::jsonb) FROM evidence) AS evidence,
           (SELECT COALESCE(jsonb_agg(data_request_id) FILTER (WHERE row_count > 0), '[]') FROM latest)
             AS succeeded_requests
  `);
  const { payload, evidence, succeeded_requests } = result.rows[0];
  // Keep one evidence record per load. Archived request URLs remain unmodified;
  // exact registered publisher requests can have multiple source-document links.
  const publishedEvidence = new Map(Object.entries(evidence).map(([loadId, { requestId, ...source }]) => {
    const publicationUris = readPublicEfficiencySourceUris(requestId ?? '', source.uri);
    return [loadId, publicationUris.length ? { ...source, uri: publicationUris[0], publicationUris } : source];
  }));
  const attach = <T>(rows: (T & { loadId: string })[] = []) =>
    rows.map(({ loadId, ...values }) => ({ ...values as T, evidence: publishedEvidence.get(loadId)! }));
  return {
    succeededRequests: succeeded_requests,
    sourceLoadIds: [...publishedEvidence.keys()].sort(),
    functions: attach(payload.functions), population: attach(payload.population), needs: attach(payload.needs),
    prices: attach(payload.prices), audits: attach(payload.audits), spending: attach(payload.spending),
    bands: attach(payload.bands), contracts: attach(payload.contracts),
  };
}
