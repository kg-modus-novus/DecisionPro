import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { config, BW_ROOT } from '../config.js';

const { Pool } = pg;

let pool: pg.Pool | null = null;

export function getPool() {
  if (!pool) {
    pool = new Pool({ connectionString: config.databaseUrl });
  }
  return pool;
}

export async function withClient<T>(fn: (client: pg.PoolClient) => Promise<T>) {
  const client = await getPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function migrate() {
  const files = [
    '001_schemas.sql',
    '002_hydration.sql',
    '003_multi_period_landing.sql',
    '004_kentucky_operational_sources.sql',
    '005_ofr_federal_award_grain.sql',
    '006_ofr_identity_crosswalk.sql',
    '007_ofr_nonprofit_financials.sql',
    '008_ofr_facility_financial_distress.sql',
    '009_ofr_ownership_network.sql',
    '010_ofr_subaward_flow_graph.sql',
    '011_ofr_program_horizon_events.sql',
    '012_ofr_funding_runway_governance.sql',
    '013_depot_gap_closure.sql',
    '014_award_type_and_county_access.sql',
    '015_tmsis_share_surge.sql',
    '016_tmsis_nppes_counts.sql',
    '017_policy_event.sql',
    '018_biller_oversight_aggregate.sql',
    '019_efficiency_sources.sql',
    '020_efficiency_candidates.sql',
    '021_efficiency_single_audit_provenance.sql',
  ];
  await withClient(async (c) => {
    for (const name of files) {
      const sql = await fs.readFile(path.join(BW_ROOT, 'sql', name), 'utf8');
      await c.query(sql);
    }
  });
}

export async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
