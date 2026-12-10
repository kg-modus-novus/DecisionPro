import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { WithEfficiencyLoadHistoryLock } from './LoadHistoryAtoms.js';

test('recovery marks only interrupted REAL attempts for the held key before starting a new run', async () => {
  const events: string[] = [];
  const client = {
    async query(sql: string, args: unknown[]) {
      if (sql.includes('pg_try_advisory_lock')) {
        assert.deepEqual(args, ['decisionpro-bw:efficiency:efficiency-load-asfin']);
        events.push('lock');
        return { rows: [{ acquired: true }] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        assert.deepEqual(args, ['decisionpro-bw:efficiency:efficiency-load-asfin']);
        events.push('unlock');
        return { rows: [{ released: true }] };
      }
      assert.match(sql, /UPDATE bw_ctl.load_history/);
      assert.match(sql, /SET status = 'FAILED'/);
      assert.match(sql, /WHERE data_request_id = \$1 AND status = 'RUNNING' AND load_class = 'REAL'/);
      assert.deepEqual(args, ['efficiency-load-asfin']);
      events.push('recover');
      return { rows: [] };
    },
  } as unknown as pg.PoolClient;
  await assert.rejects(
    WithEfficiencyLoadHistoryLock(client, 'efficiency-load-asfin', async () => {
      events.push('begin new run');
      throw new Error('Run failed');
    }),
    /Run failed/,
  );
  assert.deepEqual(events, ['lock', 'recover', 'begin new run', 'unlock']);
});

test('a live holder prevents both recovery and execution', async () => {
  let queries = 0;
  const client = {
    async query() {
      queries++;
      return { rows: [{ acquired: false }] };
    },
  } as unknown as pg.PoolClient;
  await assert.rejects(
    WithEfficiencyLoadHistoryLock(client, 'efficiency-load-asfin', async () => assert.fail('source execution started')),
    /already holds/,
  );
  assert.equal(queries, 1);
});
