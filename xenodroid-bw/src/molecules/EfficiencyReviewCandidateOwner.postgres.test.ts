import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { config } from '../config.js';
import { EfficiencyReviewCandidateOwner } from './EfficiencyReviewCandidateOwner.js';

const runLocalPostgres = process.env.DECISIONPRO_BW_EFFICIENCY_PG_TEST === '1';

test('a warehouse session crash keeps the prior candidate while the next holder fails the interrupted attempt',
  { skip: !runLocalPostgres, timeout: 20_000 }, async () => {
    const connection = new URL(config.databaseUrl);
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(connection.hostname),
      'The integration test requires a local PostgreSQL host.');
    const database = 'decisionpro_efficiency_test_' + randomUUID().slice(0, 8);
    assert.match(database, /^decisionpro_efficiency_test_[a-f\d]{8}$/);
    const admin = new pg.Client({ connectionString: connection.toString() });
    await admin.connect();
    await admin.query('CREATE DATABASE ' + database);

    connection.pathname = '/' + database;
    const observer = new pg.Client({ connectionString: connection.toString() });
    const interrupted = new pg.Client({ connectionString: connection.toString() });
    const retry = new pg.Client({ connectionString: connection.toString() });
    // The integration test deliberately closes this one test session at the backend.
    interrupted.on('error', () => {});

    try {
      await observer.connect();
      await interrupted.connect();
      await retry.connect();
      for (const migration of ['001_schemas', '019_efficiency_sources', '020_efficiency_candidates']) {
        const migrationUrl = new URL('../../sql/' + migration + '.sql', import.meta.url);
        await observer.query(await readFile(migrationUrl, 'utf8'));
      }
      await observer.query(
        "INSERT INTO bw_ctl.load_history (load_history_id,data_request_id,started_at,completed_at,source_uri,status,load_class,row_count) " +
        "VALUES ('previous-success','efficiency-screen-E06',NOW(),NOW(),'local test fixture','SUCCEEDED','REAL',1)",
      );
      await observer.query(
        "INSERT INTO bw_dso.dso_efficiency_candidate (state_code,method_code,subject_key,period,status,as_of_date,group_count,figures,load_history_id) " +
        "VALUES ('WV','E06','fixture','2026','detected','2026-11-19',18,'{}','previous-success')",
      );
      await observer.query(
        'INSERT INTO bw_dso.dso_efficiency_candidate_claim (state_code,method_code,subject_key,period,claim,load_history_id) ' +
        "VALUES ('WV','E06','fixture','2026','{}','previous-success')",
      );

      const interruptedPid = (await interrupted.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const selectAttempts = () => observer.query<{ load_history_id: string; status: string; row_count: number }>(
        "SELECT load_history_id,status,row_count FROM bw_ctl.load_history WHERE data_request_id='efficiency-screen-E06' " +
        'ORDER BY started_at,load_history_id',
      );
      let interruptedLoad = '';
      const crashingOwner = new EfficiencyReviewCandidateOwner({
        async query(sql: string, values?: unknown[]) {
          if (sql.includes('WITH latest AS')) {
            const running = (await selectAttempts()).rows.filter(row => row.status === 'RUNNING');
            assert.equal(running.length, 1, 'A second connection sees the durable attempt before the source read.');
            interruptedLoad = running[0].load_history_id;
            const killed = await observer.query<{ terminated: boolean }>(
              'SELECT pg_terminate_backend($1) AS terminated', [interruptedPid],
            );
            assert.equal(killed.rows[0].terminated, true);
          }
          return interrupted.query(sql, values);
        },
      } as Pick<pg.PoolClient, 'query'>);
      await assert.rejects(crashingOwner.DetectContractRenewalCandidates(), /terminated|not queryable|administrator command/i);
      assert.ok(interruptedLoad);
      assert.equal((await selectAttempts()).rows.find(row => row.load_history_id === interruptedLoad)?.status, 'RUNNING');

      const rollbackOwner = new EfficiencyReviewCandidateOwner({
        async query(sql: string, values?: unknown[]) {
          const result = await retry.query(sql, values);
          if (sql.includes('INSERT INTO bw_dso.dso_efficiency_candidate')) {
            const attempt = (await selectAttempts()).rows.find(row => row.load_history_id === interruptedLoad);
            assert.equal(attempt?.status, 'FAILED', 'The next holder marks the abandoned attempt failed before replacing its slice.');
            const staged = await retry.query<{ count: number }>('SELECT count(*)::int AS count FROM bw_dso.dso_efficiency_screen_gap');
            assert.ok(staged.rows[0].count > 0, 'The candidate transaction has inserted rows before the injected failure.');
            throw new Error('Injected error after the real publication write');
          }
          return result;
        },
      } as Pick<pg.PoolClient, 'query'>);
      await assert.rejects(rollbackOwner.DetectContractRenewalCandidates(), /Injected error/);
      assert.deepEqual((await selectAttempts()).rows.map(row => row.status), ['SUCCEEDED', 'FAILED', 'FAILED']);
      const claims = await observer.query('SELECT load_history_id FROM bw_dso.dso_efficiency_candidate_claim');
      assert.deepEqual(claims.rows, [{ load_history_id: 'previous-success' }]);
      assert.equal((await observer.query('SELECT 1 FROM bw_dso.dso_efficiency_screen_gap')).rowCount, 0);

      const finalOwner = new EfficiencyReviewCandidateOwner(retry);
      await finalOwner.DetectContractRenewalCandidates();
      assert.deepEqual((await selectAttempts()).rows.map(row => row.status), ['SUCCEEDED', 'FAILED', 'FAILED', 'SUCCEEDED']);
      assert.ok((await observer.query('SELECT 1 FROM bw_dso.dso_efficiency_screen_gap')).rowCount! > 0);
    } finally {
      await Promise.allSettled([interrupted.end(), retry.end(), observer.end()]);
      try {
        await admin.query('DROP DATABASE ' + database);
      } finally {
        await admin.end();
      }
    }
  });
