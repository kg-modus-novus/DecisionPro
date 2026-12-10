import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { EFFICIENCY_STAGE_RULES } from '../adapters/efficiencyStageRules.js';
import type { EfficiencyRuleSource } from '../adapters/efficiencyStageRules.js';
import type { EfficiencyStageContext, EfficiencyStage } from '../adapters/efficiencyStage.js';
import type { stageFederalSingleAudits } from '../adapters/federalSingleAuditBulk.js';
import { StateSpendingAggregateOwner } from './StateSpendingAggregateOwner.js';
import { StateContractRecordOwner } from './StateContractRecordOwner.js';
import { StateFunctionAggregateOwner } from './StateFunctionAggregateOwner.js';
import { PopulationAndPriceBaselineOwner } from './PopulationAndPriceBaselineOwner.js';
import { SingleAuditFindingOwner } from './SingleAuditFindingOwner.js';
import { psaStore } from '../psa/filesystemPsa.js';

type TestOutcome = 'passed' | 'unreconciled' | 'wrong stage rules' | 'write failed' | 'manifest failed' | 'gap indexing failed';
type Query = { sql: string; values: unknown[] };

const originalPsaRoot = psaStore.root;
let testPsaRoot = '';

before(async () => {
  testPsaRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'efficiency-owner-'));
  psaStore.root = testPsaRoot;
});

after(async () => {
  psaStore.root = originalPsaRoot;
  await fs.rm(testPsaRoot, { recursive: true, force: true });
});

function makeClient(outcome: TestOutcome) {
  const queries: Query[] = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      queries.push({ sql, values });
      if (/INSERT INTO bw_dso\./.test(sql)) {
        if (outcome === 'write failed') throw new Error('Snapshot insert failed');
        return { rowCount: JSON.parse(String(values[0])).length, rows: [] };
      }
      if (/INSERT INTO bw_psa_meta.object_index/.test(sql) && String(values[0]).endsWith('manifest.json')) {
        if (outcome === 'manifest failed') throw new Error('Archive manifest index failed');
      }
      if (/INSERT INTO bw_ctl.gap_object/.test(sql) && outcome === 'gap indexing failed') {
        throw new Error('Gap index failed');
      }
      return { rowCount: 1, rows: [] };
    },
  } as unknown as pg.PoolClient;
  return { client, queries };
}

function stage(
  outcome: TestOutcome,
  source: EfficiencyRuleSource,
  rows: EfficiencyStage['rows'],
) {
  return async (context: EfficiencyStageContext): Promise<EfficiencyStage> => {
    await context.archive('https://example.test/public/control', Buffer.from('test control'));
    const reconciled = outcome !== 'unreconciled' && outcome !== 'gap indexing failed';
    return {
      rows, reconciled, asOfDate: '2026-11-19',
      reason: reconciled ? 'Source controls matched.' : 'Source control did not match.',
      unblock: 'Obtain matching publisher controls for the test slice.',
      ruleParameters: outcome === 'wrong stage rules' ? { unexpectedCoverage: 1 } : EFFICIENCY_STAGE_RULES[source],
    };
  };
}

async function runSingleAudit(client: pg.PoolClient, outcome: TestOutcome) {
  const source = 'efficiency-load-fac-single-audits';
  const rules = EFFICIENCY_STAGE_RULES[source];
  const owner = new SingleAuditFindingOwner(client, async (context, years) => {
    for (const year of years) {
      for (const table of ['findings', 'general', 'awards']) {
        await context.archive('https://example.test/public/' + year + '/' + table, Buffer.from(table));
      }
    }
    const controls: Awaited<ReturnType<typeof stageFederalSingleAudits>>['controls'] = years.map(year => ({
      year, statewideReports: 1, statewideAwards: 1, publishedFindingCount: 4,
      parsedFindingCount: outcome === 'unreconciled' ? 3 : 4, stagedFindingCount: 1,
      states: ['KY'], repeatedSourceKeys: 0, conflictingPublishedLinkKeys: 0, unidentifiedProgramFindings: 0,
    }));
    return {
      auditees: [{ state_code: 'KY', auditee_ein: '000000000', audit_year: 2024, organization_label: 'State of Kentucky', report_id: 'test-report' }],
      findings: [{ state_code: 'KY', auditee_ein: '000000000', audit_year: 2024, aln: '93.777', finding_ref: '2024-01', repeat_flag: false, prior_finding_ref: '', report_id: 'test-report', requirement_code: 'A' }],
      controls, ambiguousStateAuditYears: [], asOfDate: '2026-11-19',
      ruleParameters: { ...rules, publishedDownloadYears: outcome === 'wrong stage rules' ? [2024] : [...years] },
    };
  });
  await owner.LoadSingleAuditFindingAggregate();
  return owner;
}

const owners = [
  {
    name: 'StateSpendingAggregateOwner', source: 'efficiency-spending-wv', table: 'dso_state_spending_month',
    async run(client: pg.PoolClient, outcome: TestOutcome) {
      const staged = stage(outcome, 'efficiency-spending-wv', {
        dso_state_spending_month: [{
          state_code: 'WV', agency_code: 'A1', fiscal_year: 2025, fiscal_month: 12, object_class: 'O1',
          amount: 450, payment_count: 21, last_week_amount: 200, last_week_payment_count: 10,
        }],
      });
      const owner = new StateSpendingAggregateOwner(client, undefined, { KY: staged, FL: staged, WV: staged });
      await owner.LoadWestVirginiaStateSpendingAggregate();
      return owner;
    },
  },
  {
    name: 'StateContractRecordOwner', source: 'efficiency-contracts-wv', table: 'dso_state_contract_version',
    async run(client: pg.PoolClient, outcome: TestOutcome) {
      const staged = stage(outcome, 'efficiency-contracts-wv', {
        dso_state_contract_version: [{ state_code: 'WV', contract_id: 'C1', version: 'directory', agency_code: 'STATEWIDE', vendor_label: 'Example Individual' }],
      });
      const owner = new StateContractRecordOwner(client, undefined, { KY: staged, FL: staged, WV: staged });
      await owner.LoadWestVirginiaStateContractRecords();
      return owner;
    },
  },
  {
    name: 'StateFunctionAggregateOwner', source: 'efficiency-load-asfin', table: 'dso_state_function_year',
    async run(client: pg.PoolClient, outcome: TestOutcome) {
      const staged = stage(outcome, 'efficiency-load-asfin', {
        dso_state_function_year: [{ state_code: 'KY', year: 2024, function_code: 'SF0999', measure: 'expenditure', amount: 48200 }],
      });
      const owner = new StateFunctionAggregateOwner(client, { Asfin: staged, AspepPayroll: staged, AspepFte: staged });
      await owner.LoadAsfinSnapshot();
      return owner;
    },
  },
  {
    name: 'PopulationAndPriceBaselineOwner', source: 'efficiency-load-population', table: 'dso_state_population_year',
    async run(client: pg.PoolClient, outcome: TestOutcome) {
      const staged = stage(outcome, 'efficiency-load-population', {
        dso_state_population_year: [{ state_code: 'KY', year: 2024, population: 4600000 }],
      });
      const owner = new PopulationAndPriceBaselineOwner(client, { Population: staged, Prices: staged, Needs: staged });
      await owner.LoadPopulationSnapshot();
      return owner;
    },
  },
  { name: 'SingleAuditFindingOwner', source: 'efficiency-load-fac-single-audits', table: 'dso_single_audit_auditee', run: runSingleAudit },
] as const;

for (const { name, source, table, run } of owners) {
  describe(name, () => {
    it('commits the reconciled rows and successful history together and records the rule manifest', async () => {
      const { client, queries } = makeClient('passed');
      const owner = await run(client, 'passed');
      assert.equal(owner.Status, 'SUCCEEDED');
      const begin = queries.findIndex(q => q.sql === 'BEGIN');
      const insert = queries.findIndex(q => q.sql.includes('INSERT INTO bw_dso.' + table));
      const completion = queries.findIndex(q => q.sql.includes('UPDATE bw_ctl.load_history') && q.values[1] === 'SUCCEEDED');
      const commit = queries.findIndex(q => q.sql === 'COMMIT');
      assert.ok(begin >= 0 && begin < insert && insert < completion && completion < commit);
      const manifestKey = String(queries.find(q => String(q.values[0]).endsWith('/manifest.json'))?.values[0]);
      const manifest = JSON.parse((await psaStore.GetObject(manifestKey)).toString());
      assert.deepEqual(manifest.ruleParameters, EFFICIENCY_STAGE_RULES[source]);
      assert.deepEqual(manifest.expectedRuleParameters, EFFICIENCY_STAGE_RULES[source]);
      assert.ok(manifest.objects.every((object: { contentHash: string }) => /^[a-f0-9]{64}$/.test(object.contentHash)));
      const rows = JSON.parse(String(queries[insert].values[0]));
      if (table === 'dso_state_spending_month') assert.equal(rows[0].last_week_payment_count, null);
      if (table === 'dso_state_contract_version') assert.equal(rows[0].vendor_label, null);
    });

    for (const outcome of ['unreconciled', 'wrong stage rules'] as const) {
      it('records a source gap and blocks snapshot publication for ' + outcome, async () => {
        const { client, queries } = makeClient(outcome);
        const owner = await run(client, outcome);
        assert.notEqual(owner.Status, 'SUCCEEDED');
        assert.equal(queries.some(q => q.sql === 'BEGIN'), false);
        assert.equal(queries.some(q => q.sql.includes('INSERT INTO bw_dso.')), false);
        const failed = queries.findIndex(q => q.sql.includes('UPDATE bw_ctl.load_history') && q.values[1] === 'FAILED');
        const gap = queries.findIndex(q => q.sql.includes('INSERT INTO bw_ctl.gap_object'));
        assert.ok(failed >= 0 && failed < gap);
      });
    }

    it('rolls back a partial write before recording failure and a gap', async () => {
      const { client, queries } = makeClient('write failed');
      const owner = await run(client, 'write failed');
      assert.notEqual(owner.Status, 'SUCCEEDED');
      const rollback = queries.findIndex(q => q.sql === 'ROLLBACK');
      const failed = queries.findIndex(q => q.sql.includes('UPDATE bw_ctl.load_history') && q.values[1] === 'FAILED');
      assert.ok(rollback >= 0 && rollback < failed);
      assert.equal(queries.some(q => q.sql === 'COMMIT'), false);
      assert.ok(queries.some(q => q.sql.includes('INSERT INTO bw_ctl.gap_object')));
    });
  });
}

it('closes failed history even when the archive manifest cannot be indexed', async () => {
  const { client, queries } = makeClient('manifest failed');
  const owner = await owners[2].run(client, 'manifest failed');
  assert.equal(owner.Status, 'FAILED');
  assert.ok(queries.some(q => q.sql.includes('UPDATE bw_ctl.load_history') && q.values[1] === 'FAILED'));
  assert.equal(queries.filter(q => String(q.values[0]).endsWith('manifest.json')).length, 1);
});

it('closes failed history before a failed gap write can interrupt it', async () => {
  const { client, queries } = makeClient('gap indexing failed');
  await assert.rejects(owners[2].run(client, 'gap indexing failed'), /Gap index failed/);
  assert.ok(queries.some(q => q.sql.includes('UPDATE bw_ctl.load_history') && q.values[1] === 'FAILED'));
});

it('withholds Kentucky vendor names even if they carry an organization marker', async () => {
  const { client, queries } = makeClient('passed');
  const staged = stage('passed', 'efficiency-contracts-ky', {
    dso_state_contract_version: [{
      state_code: 'KY', contract_id: 'C1', version: '1', agency_code: 'A1', vendor_label: 'Example Company',
    }],
  });
  const owner = new StateContractRecordOwner(client, undefined, { KY: staged, FL: staged, WV: staged });
  await owner.LoadKentuckyStateContractRecords();
  assert.equal(owner.Status, 'SUCCEEDED');
  assert.equal(owner.VendorLabelsWithheldCount, 1);
  const write = queries.find(query => query.sql.includes('INSERT INTO bw_dso.dso_state_contract_version'));
  assert.ok(write);
  assert.equal(JSON.parse(String(write.values[0]))[0].vendor_label, null);
});
