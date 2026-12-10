import type pg from 'pg';
import { RedactCredentialedUri } from '../atoms/GovernedHttpClient.js';
import type { GovernedHttpClient } from '../atoms/GovernedHttpClient.js';
import { EFFICIENCY_STAGE_RULES } from '../adapters/efficiencyStageRules.js';
import type { EfficiencyRuleSource, EfficiencyRuleParameters } from '../adapters/efficiencyStageRules.js';
import type { EfficiencyStageContext } from '../adapters/efficiencyStage.js';
import { psaStore } from '../psa/filesystemPsa.js';

export interface EfficiencySourceDefinition {
  requestId: EfficiencyRuleSource;
  systemId: string;
  publisher: string;
  title: string;
  uri: string;
  unblock: string;
}

export interface EfficiencySourceObject {
  objectKey: string;
  contentHash: string;
  byteLength: number;
  sourceUri: string;
}

export const WITHHELD_SOURCE_VALUE = Symbol('withheld Efficiency source value');

export function normalizeEfficiencyStageWithheldValues(rows: Record<string, Record<string, unknown>[]>) {
  return Object.fromEntries(Object.entries(rows).map(([table, stagedRows]) => [
    table,
    stagedRows.map(row => Object.fromEntries(Object.entries(row).map(([field, value]) =>
      [field, value ?? WITHHELD_SOURCE_VALUE]))),
  ]));
}

export type EfficiencyTable = {
  name: `dso_${string}`;
  columns: Record<string, 'text' | 'integer' | 'bigint' | 'numeric' | 'boolean' | 'date'>;
};

export async function registerEfficiencySource(client: pg.PoolClient, source: EfficiencySourceDefinition) {
  await client.query(
    `INSERT INTO bw_ctl.source_system (from_sys_id, publisher, tos_grade, base_uri)
     VALUES ($1, $2, 'ATTRIBUTABLE', $3)
     ON CONFLICT (from_sys_id) DO NOTHING`,
    [source.systemId, source.publisher, source.uri],
  );
  await client.query(
    `INSERT INTO bw_ctl.data_request (data_request_id, from_sys_id, target_psa_prefix, load_class)
     VALUES ($1, $2, $3, 'REAL')
     ON CONFLICT (data_request_id) DO NOTHING`,
    [source.requestId, source.systemId, `efficiency/${source.requestId}`],
  );
}

export async function retainEfficiencySourceObject(
  client: pg.PoolClient,
  source: EfficiencySourceDefinition,
  loadHistoryId: string,
  name: string,
  sourceUri: string,
  bytes: Buffer,
): Promise<EfficiencySourceObject> {
  const objectKey = `efficiency/${source.requestId}/${loadHistoryId}/${name}`;
  const retained = await psaStore.PutObject(objectKey, bytes);
  const result = await client.query(
    `INSERT INTO bw_psa_meta.object_index
       (object_key, from_sys_id, load_history_id, load_class, content_hash, byte_length)
     VALUES ($1, $2, $3, 'REAL', $4, $5)`,
    [retained.objectKey, source.systemId, loadHistoryId, retained.contentHash, retained.byteLength],
  );
  if (result.rowCount !== 1) throw new Error('The retained Efficiency source object was not indexed.');
  return { ...retained, sourceUri: RedactCredentialedUri(sourceUri) };
}

export function createEfficiencySourceArchive(
  client: pg.PoolClient,
  source: EfficiencySourceDefinition,
  loadHistoryId: string,
  http: GovernedHttpClient,
) {
  const objects: EfficiencySourceObject[] = [];
  const context: EfficiencyStageContext = {
    client: http,
    archive: async (uri, bytes) => {
      const name = `${String(objects.length + 1).padStart(5, '0')}.raw`;
      const object = await retainEfficiencySourceObject(client, source, loadHistoryId, name, uri, bytes);
      objects.push(object);
      return object.objectKey;
    },
  };
  function writeManifest(ruleParameters: EfficiencyRuleParameters = {}) {
    return retainEfficiencySourceObject(
      client, source, loadHistoryId, 'manifest.json', source.uri,
      Buffer.from(JSON.stringify({
        sourceRequestId: source.requestId,
        loadHistoryId,
        expectedRuleParameters: EFFICIENCY_STAGE_RULES[source.requestId],
        ruleParameters,
        objects,
      }, null, 2)),
    );
  }
  return { context, objects, writeManifest };
}

export async function insertEfficiencyRows(
  transaction: pg.PoolClient,
  table: EfficiencyTable,
  loadHistoryId: string,
  rows: Record<string, unknown>[],
): Promise<number> {
  if (!rows.length) return 0;
  // Table and column names are declarations owned by the calling container.
  // The JSON parameters carry the staged row values separately from the SQL.
  const columns = Object.keys(table.columns);
  const definitions = Object.entries(table.columns).map(([column, type]) => `${column} ${type}`);
  const staged = rows.map((row) => Object.fromEntries(columns.map((column) =>
    [column, row[column] === WITHHELD_SOURCE_VALUE ? null : row[column]])));
  const inserted = await transaction.query(
    `INSERT INTO bw_dso.${table.name} (${columns.join(', ')}, load_history_id)
     SELECT ${columns.join(', ')}, $2
       FROM jsonb_to_recordset($1::jsonb) AS staged(${definitions.join(', ')})`,
    [JSON.stringify(staged), loadHistoryId],
  );
  return inserted.rowCount ?? 0;
}

export async function indexEfficiencySourceGap(
  client: pg.PoolClient,
  source: EfficiencySourceDefinition,
  loadHistoryId: string,
  reason: string,
  unblock: string,
) {
  await client.query(
    `INSERT INTO bw_ctl.gap_object
       (gap_id, title, need, rooms, paid_follow_on, load_history_id)
     VALUES ($1, $2, $3, ARRAY['efficiency-analysis'], $4, $5)`,
    [`efficiency-source-${loadHistoryId}`, source.title, reason, unblock, loadHistoryId],
  );
}
