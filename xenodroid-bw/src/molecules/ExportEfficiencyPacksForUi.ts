import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { containsAnyTextTerm, EXTERNAL_PROHIBITED_TERMS } from '../../../shared/briefingTextGuards.mjs';
import { FloridaBudgetComparisonOwner } from './FloridaBudgetComparisonOwner.js';
import { EFFICIENCY_AUDIT_CLUSTER_NAMES } from '../lib/efficiencyMethodReferences.js';
import { REPO_ROOT } from '../config.js';

export const EFFICIENCY_PACK_SCHEMA = 'decisionpro/efficiency-packs/v1';
const PACK_STATES = ['KY', 'FL', 'WV'];
const FIGURE_FIELDS = {
  E01: ['functionCode', 'measure', 'year', 'actual', 'expectedLow', 'expectedHigh', 'rawRank', 'adjustedRank'],
  E15: ['functionCode', 'measure', 'baseYear', 'year', 'growthPercent', 'baselineBufferPercent', 'baselineLow', 'baselineHigh', 'residualLow', 'residualHigh'],
  E14: ['aln', 'clusterName', 'year', 'consecutiveYears'],
  E05: ['agencyCode', 'objectClass', 'fiscalYear', 'lastMonthPercent', 'peerMedianPercent', 'lastWeekPercent'],
  E06: ['agencyCode', 'fiscalYear', 'contractCount', 'amendedCount', 'otherAuthorityCount', 'expiringCount'],
  E07: ['agencyCode', 'fiscalYear', 'threshold', 'windowLower', 'observedCount', 'predictedCount'],
} as const;
type MethodCode = keyof typeof FIGURE_FIELDS;
const METHODS = Object.keys(FIGURE_FIELDS);
const FIGURE_CODES = new Set(['functionCode', 'measure', 'aln', 'agencyCode', 'objectClass']);
const MINIMUM_PUBLISHABLE_GROUP = 11;
const PUBLIC_PERIOD = /^(?:FY )?\d{4}(?:[-–]\d{4}|-\d{2}-\d{2})?$/;
type ClaimRead = {
  formulaId: string; methodVersion: string | number; formula: string;
  inputLoadIds: string[]; inputs: unknown; figure: unknown; range?: number[];
  confidenceGrade: number; reviewer: string; sourceUris: string[];
  sourceObjectIds: string[]; sourceHashes: string[]; identifiers: string[];
  valueBasis: string; reconciliation: unknown; limits: string[];
};

type CandidateRead = {
  state_code: string; method_code: MethodCode; subject_key: string; period: string;
  as_of_date: string; group_count: number; load_history_id: string; figures: Record<string, unknown>; claim: ClaimRead;
};
type GapRead = {
  state_code: string; method_code: MethodCode; gap_code: string; reason: string; unblock_path: string;
};
type RunRead = {
  method_code: MethodCode; load_history_id: string; completed_at: string;
  coverage: Partial<Record<string, 'run' | 'partial' | 'not-run'>>;
  coverage_detail?: Partial<Record<string, string>>;
};
type ProjectionRead = { candidates: CandidateRead[]; gaps: GapRead[]; runs: RunRead[] };

function isPublicSourceUri(value: string) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
      && !Array.from(url.searchParams.keys()).some((key) => /auth|key|password|secret|session|signature|token/i.test(key));
  } catch {
    return false;
  }
}

function isNonemptyStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string' && entry.length > 0);
}

function projectFigures(row: CandidateRead) {
  const figures: Record<string, string | number> = {};
  for (const field of FIGURE_FIELDS[row.method_code]) {
    const value = row.figures[field];
    if (value === undefined || value === null) continue;
    if (field === 'clusterName' && typeof value === 'string' && value === (EFFICIENCY_AUDIT_CLUSTER_NAMES[String(row.figures.aln)] ?? `federal program ${row.figures.aln}`)) {
      figures[field] = value;
    } else if (FIGURE_CODES.has(field) && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(String(value))) {
      figures[field] = String(value);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      figures[field] = value;
    } else {
      throw new Error(`invalid public figure field for ${row.method_code}: ${field}`);
    }
  }
  if (row.method_code === 'E14') {
    const inputs = row.claim?.inputs as { linkedReferences?: { year: number; auditRef: string }[] } | undefined;
    const latest = inputs?.linkedReferences?.find(link => link.year === row.figures.year);
    if (latest && /^\d{4}-\d{2,5}$/.test(latest.auditRef)) figures.findingReference = latest.auditRef;
  }
  return figures;
}

function projectSourceChecks(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) throw new Error('Missing source reconciliation evidence');
  return value.map(check => {
    if (!check || !/^\d{4}-\d{2}-\d{2}$/.test(check.asOfDate) || check.result !== 'Source load reconciled'
      || !Number.isSafeInteger(check.sourceRowCount) || check.sourceRowCount < 1) {
      throw new Error('Invalid source reconciliation evidence');
    }
    return { asOfDate: check.asOfDate, result: check.result, sourceRowCount: check.sourceRowCount };
  });
}

function projectClaim(row: CandidateRead) {
  const claim = row.claim;
  if (!claim || !claim.formulaId || !claim.methodVersion || !claim.formula || !claim.valueBasis
    || !claim.reviewer || ![1, 2, 3].includes(claim.confidenceGrade)
    || !isNonemptyStringList(claim.inputLoadIds) || !isNonemptyStringList(claim.sourceObjectIds)
    || !isNonemptyStringList(claim.identifiers) || !isNonemptyStringList(claim.sourceHashes)
    || !claim.sourceHashes.every((hash) => /^[a-f0-9]{64}$/i.test(hash))
    || claim.reconciliation == null || claim.figure == null || claim.inputs == null
    || !isNonemptyStringList(claim.sourceUris) || !claim.sourceUris.every(isPublicSourceUri)
    || !/^\d{4}-\d{2}-\d{2}$/.test(row.as_of_date) || !PUBLIC_PERIOD.test(row.period)) {
    throw new Error(`incomplete public claim ledger for ${row.method_code}`);
  }
  // The candidate owner supplies derived numeric inputs and institutional
  // identifiers. Only named ledger fields cross the serialization boundary.
  return {
    formulaId: claim.formulaId,
    methodVersion: String(claim.methodVersion),
    formula: claim.formula,
    range: claim.range ?? [],
    confidenceGrade: claim.confidenceGrade,
    sourceUris: claim.sourceUris,
    valueBasis: claim.valueBasis,
    period: row.period,
    asOfDate: row.as_of_date,
    reconciliation: projectSourceChecks(claim.reconciliation),
    limits: claim.limits ?? [],
  };
}

export function serializeEfficiencyPacks(read: ProjectionRead) {
  const candidates = read.candidates.filter((row) => row.group_count >= MINIMUM_PUBLISHABLE_GROUP).map((row) => ({
    stateCode: row.state_code,
    methodCode: row.method_code,
    subjectKey: row.subject_key,
    period: row.period,
    asOfDate: row.as_of_date,
    groupCount: row.group_count,
    figures: projectFigures(row),
    claim: projectClaim(row),
  }));
  const payload = {
    schema: EFFICIENCY_PACK_SCHEMA,
    loadClass: 'REAL',
    candidates,
    gaps: read.gaps.map((row) => ({
      stateCode: row.state_code,
      methodCode: row.method_code,
      gapCode: row.gap_code,
      reason: row.reason,
      unblockPath: row.unblock_path,
    })),
    coverage: read.runs.flatMap((row) => PACK_STATES.filter((state) => row.coverage?.[state]).map((stateCode) => ({
      stateCode, methodCode: row.method_code, status: row.coverage[stateCode], detail: row.coverage_detail?.[stateCode] ?? '',
    }))),
    runs: read.runs.map((row) => ({
      methodCode: row.method_code,
      completedAt: row.completed_at,
    })),
  };
  if (containsAnyTextTerm(payload, EXTERNAL_PROHIBITED_TERMS)) {
    throw new Error('efficiency pack projection contains prohibited external text');
  }
  return payload;
}

// architecture-record: T1 A1 L1 R1 ADR-002
/** Read-only projection from the latest succeeded REAL run of each method. */
export class ExportEfficiencyPacksForUi {
  Status: 'INITIAL' | 'SUCCEEDED' | 'FAILED' = 'INITIAL';
  ErrorMessage = '';
  ExportPath = path.join(REPO_ROOT, 'wireframe V1', 'app', 'src', 'data', 'alp', 'efficiencyPacks.js');
  CandidateCount = 0;
  GapCount = 0;
  RunCount = 0;
  ExportBytes = 0;

  constructor(private readonly client: pg.PoolClient) {}

  async Run() {
    if (this.Status !== 'INITIAL') return;
    const tempPath = `${this.ExportPath}.${randomUUID()}.tmp`;
    try {
      const { rows: [read] } = await this.client.query<ProjectionRead>(
        `WITH runs AS (
           SELECT DISTINCT ON (data_request_id)
                  substr(data_request_id, length('efficiency-screen-') + 1) AS method_code,
                  load_history_id, completed_at, notes::jsonb->'coverage' AS coverage,
                  notes::jsonb->'coverageDetail' AS coverage_detail
             FROM bw_ctl.load_history
            WHERE load_class = 'REAL' AND status = 'SUCCEEDED' AND data_request_id = ANY($1::text[])
            ORDER BY data_request_id, completed_at DESC NULLS LAST, load_history_id DESC
         ), candidates AS (
           SELECT candidate.state_code, candidate.method_code, candidate.subject_key, candidate.period,
                  to_char(candidate.as_of_date, 'YYYY-MM-DD') AS as_of_date, candidate.group_count, candidate.load_history_id,
                  candidate.figures, ledger.claim
             FROM bw_dso.dso_efficiency_candidate AS candidate
             JOIN runs USING (load_history_id, method_code)
             LEFT JOIN bw_dso.dso_efficiency_candidate_claim AS ledger
               USING (load_history_id, state_code, method_code, subject_key, period)
            WHERE candidate.state_code = ANY($2::text[]) AND candidate.status = 'detected'
         ), gaps AS (
           SELECT gap.state_code, gap.method_code, gap.gap_code, gap.reason, gap.unblock_path
             FROM bw_dso.dso_efficiency_screen_gap AS gap
             JOIN runs USING (load_history_id, method_code)
            WHERE gap.state_code = ANY($2::text[])
         )
         SELECT COALESCE((SELECT jsonb_agg(candidates ORDER BY method_code, state_code, period DESC, subject_key)
                            FROM candidates), '[]') AS candidates,
                COALESCE((SELECT jsonb_agg(gaps ORDER BY method_code, state_code, gap_code)
                            FROM gaps), '[]') AS gaps,
                COALESCE((SELECT jsonb_agg(runs ORDER BY method_code) FROM runs), '[]') AS runs`,
        [METHODS.map((method) => `efficiency-screen-${method}`), PACK_STATES],
      );
      const comparison = new FloridaBudgetComparisonOwner();
      comparison.ReadFloridaBudgetComparison();
      if (comparison.Status !== 'SUCCEEDED') throw new Error('Florida report evidence failed verification');
      const payload = { ...serializeEfficiencyPacks(read), floridaBudgetComparison: comparison.BudgetComparison };
      if (containsAnyTextTerm(payload.floridaBudgetComparison, EXTERNAL_PROHIBITED_TERMS)) throw new Error('Invalid Florida comparison public text');
      const source = `// Generated by XenoDroid BW. Regenerate with npx tsx src/cli.ts efficiency-export.\nexport const EFFICIENCY_PACKS = ${JSON.stringify(payload, null, 2)};\n`;
      // Replace the tracked projection only once its validation and write succeed.
      await fs.writeFile(tempPath, source, { encoding: 'utf8', flag: 'wx' });
      await fs.rename(tempPath, this.ExportPath);
      this.CandidateCount = payload.candidates.length;
      this.GapCount = payload.gaps.length;
      this.RunCount = payload.runs.length;
      this.ExportBytes = Buffer.byteLength(source);
      this.Status = 'SUCCEEDED';
    } catch (error) {
      this.Status = 'FAILED';
      this.ErrorMessage = error instanceof Error ? error.message : String(error);
    } finally {
      await fs.rm(tempPath, { force: true });
    }
  }
}
