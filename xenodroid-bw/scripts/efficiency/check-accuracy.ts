import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { config, REPO_ROOT } from '../../src/config.js';
import { withClient, closePool } from '../../src/db/pool.js';

const expectedSources = [
  'contracts-fl',
  'contracts-ky',
  'contracts-wv',
  'spending-fl',
  'spending-ky',
  'spending-wv',
  'load-asfin',
  'load-aspep-payroll',
  'load-aspep-fte',
  'load-population',
  'load-prices',
  'load-needs',
  'load-fac-single-audits',
].map((name) => 'efficiency-' + name);
const tables = [
  'state_function_year',
  'state_population_year',
  'state_need_year',
  'price_index_year',
  'single_audit_auditee',
  'single_audit_finding',
  'state_spending_month',
  'state_payment_band_year',
  'state_contract_version',
];
const methods = ['E01', 'E05', 'E06', 'E07', 'E14', 'E15'];
try {
  await withClient(async (c) => {
    // Each snapshot is immutable. Check the exact load IDs captured by this read.
    const { rows } = await c.query(
      "SELECT DISTINCT ON(data_request_id) * FROM bw_ctl.load_history WHERE data_request_id = ANY($1) AND load_class='REAL' ORDER BY data_request_id,started_at DESC,load_history_id DESC",
      [[...expectedSources, ...methods.map((m) => 'efficiency-screen-' + m)]],
    );
    assert.equal(
      rows.length,
      expectedSources.length + methods.length,
      'All requested sources and methods have run',
    );
    const projection = (await import(pathToFileURL(path.join(REPO_ROOT, 'wireframe V1/app/src/data/alp/efficiencyPacks.js')).href)).EFFICIENCY_PACKS;
    assert.equal(projection.loadClass, 'REAL');
    assert.equal(projection.coverage.length, 3 * methods.length);
    assert.ok(projection.floridaBudgetComparison.sourceUri.startsWith('https://'));
    const countSql = tables
      .map((table) => 'SELECT count(*) n FROM bw_dso.dso_' + table + ' WHERE load_history_id=$1')
      .join(' UNION ALL ');
    // Validate both the latest attempt and the effective source. A failed refresh
    // may coexist with a usable earlier success under ADR-002.
    const successes = await c.query(
      "SELECT DISTINCT ON (data_request_id) * FROM bw_ctl.load_history WHERE data_request_id = ANY($1) AND load_class='REAL' AND status='SUCCEEDED' ORDER BY data_request_id, completed_at DESC NULLS LAST, load_history_id DESC",
      [[...expectedSources, ...methods.map(method => 'efficiency-screen-' + method)]],
    );
    const audited = new Map([...rows, ...successes.rows].map(row => [row.load_history_id, row]));
    for (const row of audited.values()) {
      const id = row.load_history_id;
      if (row.data_request_id.startsWith('efficiency-screen-')) {
        if (row.status === 'FAILED') {
          const failed = await c.query('SELECT count(*) FROM bw_dso.dso_efficiency_candidate WHERE load_history_id=$1', [id]);
          assert.equal(Number(failed.rows[0].count), 0);
          assert.ok(successes.rows.some(success => success.data_request_id === row.data_request_id), 'No successful snapshot for ' + row.data_request_id);
          continue;
        }
        assert.equal(row.status, 'SUCCEEDED', row.data_request_id);
        const {
          rows: [v],
        } = await c.query(
          `SELECT (SELECT count(*) FROM bw_dso.dso_efficiency_candidate WHERE load_history_id=$1) candidates,
          (SELECT count(*) FROM bw_dso.dso_efficiency_candidate_claim WHERE load_history_id=$1) claims,
          (SELECT count(*) FROM bw_dso.dso_efficiency_screen_gap WHERE load_history_id=$1 AND unblock_path<>'') gaps`,
          [id],
        );
        assert.equal(Number(v.candidates), row.row_count);
        assert.equal(v.claims, v.candidates);
        const method = row.data_request_id.slice('efficiency-screen-'.length);
        const published = projection.candidates.filter((candidate: {methodCode: string}) => candidate.methodCode === method);
        assert.equal(published.length, Number(v.candidates), method + ' published candidates');
        assert.equal(projection.gaps.filter((gap: {methodCode: string}) => gap.methodCode === method).length, Number(v.gaps), method + ' published gaps');
        const coverage = projection.coverage.filter((entry: {methodCode: string}) => entry.methodCode === method);
        assert.deepEqual(coverage.map((entry: {stateCode: string}) => entry.stateCode).sort(), ['FL','KY','WV']);
        assert.ok(coverage.every((entry: {status: string}) => ['run', 'partial', 'not-run'].includes(entry.status)));
        console.log(row.data_request_id, row.status, JSON.stringify(v));
        continue;
      }
      assert.ok(['FAILED', 'SUCCEEDED'].includes(row.status), row.data_request_id + ' is still running');
      const stored = Number((await c.query('SELECT SUM(n) AS n FROM (' + countSql + ') stored', [id])).rows[0].n);
      assert.equal(stored, row.row_count, row.data_request_id + ' DSO row count');
      if (row.status === 'FAILED') {
        assert.equal(stored, 0);
        const gap = await c.query(
          "SELECT gap_id FROM bw_ctl.gap_object WHERE load_history_id=$1 AND need<>'' AND paid_follow_on<>''",
          [id],
        );
        assert.ok(gap.rowCount, row.data_request_id + ' has an actionable source Gap');
      } else assert.ok(stored > 0);
      const objects = await c.query(
        "SELECT object_key,byte_length,content_hash FROM bw_psa_meta.object_index WHERE load_history_id=$1 AND load_class='REAL'",
        [id],
      );
      // A transport failure before the first response has no bytes to archive.
      // Its failed status, empty DSO and actionable Gap were checked above.
      if (!objects.rowCount) {
        assert.equal(row.status, 'FAILED', row.data_request_id + ' succeeded without retained source bytes');
        assert.match(row.notes ?? '', /fetch failed|governed fetch|timed? out|network|connect/i);
      }
      for (const o of objects.rows) {
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of createReadStream(path.join(config.psaRoot, o.object_key))) {
          hash.update(chunk);
          size += chunk.length;
        }
        assert.equal(size, Number(o.byte_length), o.object_key + ' byte count');
        assert.equal(hash.digest('hex'), o.content_hash, o.object_key + ' digest');
      }
      console.log(row.data_request_id, row.status, stored, 'DSO rows,', objects.rowCount, 'verified PSA objects');
    }
  });
} finally {
  await closePool();
}
