import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { config } from '../config.js';
import { RetrieveAndLoadOwnershipNetwork } from './RetrieveAndLoadOwnershipNetwork.js';

const committedSnapshot = { interests: 6, chains: 2, metrics: 4 };
const universe = [
  { ccn: '181100', facility_type: 'hospital', state_code: 'KY', facility_name: 'Kentucky Hospital' },
  { ccn: '101100', facility_type: 'hospital', state_code: 'FL', facility_name: 'Florida Hospital' },
  { ccn: '185100', facility_type: 'snf', state_code: 'KY', facility_name: 'Kentucky Nursing Center' },
  { ccn: '105100', facility_type: 'snf', state_code: 'FL', facility_name: 'Florida Nursing Center' },
];
const sourceRecords = (facilityType: string) => universe.filter(row => row.facility_type === facilityType)
  .map(row => ({
    'ORGANIZATION NAME': row.facility_name,
    'TYPE - OWNER': 'O',
    'ORGANIZATION NAME - OWNER': 'Example Care Company',
    'ROLE TEXT - OWNER': 'Owner',
    'ASSOCIATION DATE - OWNER': '2024-01-01',
  }));

function sourceAccess(overrides: Partial<ConstructorParameters<typeof RetrieveAndLoadOwnershipNetwork>[1]> = {}) {
  return {
    fetchPage: async (uri: string) => sourceRecords(uri.startsWith(config.cmsOwnershipHospitalUri) ? 'hospital' : 'snf'),
    readCached: async (path: string) => JSON.stringify(sourceRecords(path.includes('hospital') ? 'hospital' : 'snf')),
    retain: async (objectKey: string, bytes: Buffer) => ({ objectKey, byteLength: bytes.length, contentHash: 'a'.repeat(64) }),
    ...overrides,
  };
}

function setupWarehouse() {
  const snapshots = { committed: { ...committedSnapshot } };
  const attempts: { client: string; sql: string; params: unknown[] }[] = [];
  let lockHolder = '';
  function connect(name: string, failDuringReplacement = false) {
    let pending: typeof committedSnapshot | undefined;
    return {
      async query(sql: string, params: unknown[] = []) {
        attempts.push({ client: name, sql, params });
        if (sql === 'BEGIN') {
          pending = { ...snapshots.committed };
          return { rows: [] };
        }
        if (sql.includes('pg_try_advisory_xact_lock')) {
          const acquired = lockHolder === '';
          if (acquired) lockHolder = name;
          return { rows: [{ ownership: acquired, hcris: acquired }] };
        }
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          if (sql === 'COMMIT') snapshots.committed = { ...pending! };
          pending = undefined;
          if (lockHolder === name) lockHolder = '';
          return { rows: [] };
        }
        if (sql.includes('SELECT load_history_id FROM bw_ctl.load_history')) {
          return { rows: [{ load_history_id: 'hcris-succeeded' }] };
        }
        if (sql.includes('FROM bw_dso.dso_facility_cost_report') && sql.includes('facility_name')) return { rows: universe };
        if (sql.startsWith('DELETE')) {
          assert.ok(pending, 'deletion stays inside the atomic replacement transaction');
          assert.equal(lockHolder, name, 'deletion requires the shared snapshot lock');
          if (sql.includes('dso_ownership_interest')) pending.interests = 0;
          if (sql.includes('dso_ownership_chain_rollup')) pending.chains = 0;
          if (sql.includes('cube_ownership_metric')) pending.metrics = 0;
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO bw_dso.dso_ownership_interest')) {
          assert.ok(pending);
          if (failDuringReplacement) throw new Error('injected ownership interest write failure');
          const rowCount = params.length / 10;
          pending.interests += rowCount;
          return { rows: [], rowCount };
        }
        if (sql.includes('INSERT INTO bw_cube.cube_ownership_metric')) {
          assert.ok(pending);
          pending.metrics += 1;
        }
        return { rows: [], rowCount: 1 };
      },
    } as unknown as pg.PoolClient;
  }
  return { snapshots, attempts, connect };
}

test('live refresh validates both source slices before replacing the existing snapshot', async () => {
  const warehouse = setupWarehouse();
  const owner = new RetrieveAndLoadOwnershipNetwork(warehouse.connect('live'), sourceAccess({
    fetchPage: async uri => {
      if (uri.startsWith(config.cmsOwnershipSnfUri)) throw new Error('injected CMS network failure');
      return sourceRecords('hospital');
    },
  }));
  await owner.Run();
  assert.equal(owner.Status, 'FAILED');
  assert.match(owner.ErrorMessage, /network failure/);
  assert.equal(warehouse.attempts.at(-1)?.sql, 'ROLLBACK');
  assert.deepEqual(warehouse.snapshots.committed, committedSnapshot);
  assert.equal(warehouse.attempts.some(query => /^s*(DELETE|INSERT)/.test(query.sql)), false);
});

test('invalid retained replay rolls back without replacing the good snapshot or fetching CMS', async () => {
  const warehouse = setupWarehouse();
  let liveReads = 0;
  const owner = new RetrieveAndLoadOwnershipNetwork(warehouse.connect('cached'), sourceAccess({
    fetchPage: async () => { liveReads += 1; return []; },
    readCached: async path => path.includes('hospital') ? JSON.stringify(sourceRecords('hospital')) : 'invalid file',
  }));
  await owner.Run({ hospital: 'hospital', snf: 'snf' });
  assert.equal(owner.Status, 'FAILED');
  assert.match(owner.ErrorMessage, /retained snf ownership file does not contain valid CMS records/);
  assert.equal(liveReads, 0);
  assert.deepEqual(warehouse.snapshots.committed, committedSnapshot);
  assert.equal(warehouse.attempts.at(-1)?.sql, 'ROLLBACK');
  assert.equal(warehouse.attempts.some(query => query.sql.startsWith('DELETE')), false);
});

test('failed writes after clearing the staged snapshot roll back interests, chains, and metrics together', async () => {
  const warehouse = setupWarehouse();
  const owner = new RetrieveAndLoadOwnershipNetwork(warehouse.connect('cached', true), sourceAccess());
  await owner.Run({ hospital: 'hospital', snf: 'snf' });
  assert.equal(owner.Status, 'FAILED');
  assert.match(owner.ErrorMessage, /interest write failure/);
  assert.equal(warehouse.attempts.filter(query => query.sql.startsWith('DELETE')).length, 3);
  assert.equal(warehouse.attempts.at(-1)?.sql, 'ROLLBACK');
  assert.deepEqual(warehouse.snapshots.committed, committedSnapshot);
});

test('concurrent chain rebuild and cached replay cannot replace an ownership snapshot while a live refresh owns its lock', async () => {
  const warehouse = setupWarehouse();
  let allowFetch!: () => void;
  let notifyFetchStarted!: () => void;
  const allowed = new Promise<void>(resolve => { allowFetch = resolve; });
  const started = new Promise<void>(resolve => { notifyFetchStarted = resolve; });
  const live = new RetrieveAndLoadOwnershipNetwork(warehouse.connect('live'), sourceAccess({
    fetchPage: async uri => {
      if (uri.startsWith(config.cmsOwnershipHospitalUri)) {
        notifyFetchStarted();
        await allowed;
        return sourceRecords('hospital');
      }
      return sourceRecords('snf');
    },
  }));
  const liveRefresh = live.Run();
  await started;
  try {
    const chain = new RetrieveAndLoadOwnershipNetwork(warehouse.connect('chain'), sourceAccess());
    let readsWhileLocked = 0;
    const cached = new RetrieveAndLoadOwnershipNetwork(warehouse.connect('cached'), sourceAccess({
      readCached: async () => { readsWhileLocked += 1; return '[]'; },
    }));
    await chain.RebuildHcrisChainEvidence();
    await cached.Run({ hospital: 'hospital', snf: 'snf' });
    assert.equal(chain.Status, 'FAILED');
    assert.equal(cached.Status, 'FAILED');
    assert.match(chain.ErrorMessage, /already being refreshed/);
    assert.match(cached.ErrorMessage, /already being refreshed/);
    assert.equal(readsWhileLocked, 0);
    assert.deepEqual(warehouse.snapshots.committed, committedSnapshot);
    for (const name of ['chain', 'cached']) {
      assert.deepEqual(warehouse.attempts.filter(query => query.client === name).map(query =>
        query.sql.includes('pg_try_advisory_xact_lock') ? query.params : query.sql,
      ), ['BEGIN', ['DR-REAL-CMS-OWNERSHIP', 'DR-REAL-CMS-HCRIS'], 'ROLLBACK']);
    }
  } finally {
    allowFetch();
    await liveRefresh;
  }
  assert.equal(live.Status, 'SUCCEEDED');
  assert.equal(live.OwnershipRowCount, 4);
  assert.deepEqual(warehouse.snapshots.committed, { interests: 4, chains: 0, metrics: 4 });
  assert.equal(warehouse.attempts.at(-1)?.sql, 'COMMIT');
});
