import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EfficiencyStageContext } from './efficiencyStage.js';
import { stageKentuckyContracts, stageKentuckySpending } from './kentuckyEfficiency.js';

test('Kentucky counts vendor lines against publisher total and collapses one contract version', async () => {
  const row = {
    documentCode: 'SC',
    documentDepartmentCode: '030',
    documentID: '1234',
    documentVersionNumber: 2,
    documentActualAmount: 200,
  };
  const source = {
    success: true,
    rowCount: 2,
    contractArray: [
      { ...row, vendorCustomerCode: 'A' },
      { ...row, vendorCustomerCode: 'B' },
    ],
  };
  const ctx = {
    client: { FetchJson: async () => ({ json: source, bytes: Buffer.from(JSON.stringify(source)) }) },
    archive: async () => 'object',
  } as unknown as EfficiencyStageContext;
  const stage = await stageKentuckyContracts(ctx);
  assert.equal(stage.reconciled, true);
  assert.equal(stage.rows.dso_state_contract_version.length, 1);
  assert.equal(stage.rows.dso_state_contract_version[0].vendor_label, null);
  source.contractArray[1].documentActualAmount = 203;
  await assert.rejects(stageKentuckyContracts(ctx), /disagree/);
});

test('a Kentucky ledger discrepancy withholds all staged spending', async () => {
  const year = new Date().getUTCFullYear() - (new Date().getUTCMonth() < 6 ? 1 : 0);
  const aggregate = 'FiscalYear,DepartmentCode,ObjectCode,TotalPurchases\n' + year + ',030,E111,100.00\n';
  const detail =
    'FiscalYear,DepartmentCode,ObjectCode,ClassCode,DateOfService,Amount\n' +
    year +
    ',030,E111,110,' +
    year +
    '-06-30,1.00\n';
  const ctx = {
    client: {
      FetchBytes: async (url: string) => ({
        bytes: Buffer.from(url.includes('SpendingDownload') ? aggregate : detail),
      }),
    },
    archive: async () => 'object',
  } as unknown as EfficiencyStageContext;
  const result = await stageKentuckySpending(ctx);
  assert.equal(result.reconciled, false);
  assert.deepEqual(result.rows, {});
  assert.match(result.reason, /99.00/);
});
