import assert from 'node:assert/strict';
import test from 'node:test';
import type { GovernedHttpClient } from '../atoms/GovernedHttpClient.js';
import type { EfficiencyStageContext } from './efficiencyStage.js';
import { parseWestVirginiaContractDirectory } from './westVirginiaEfficiencyContracts.js';
import { stageWestVirginiaSpending } from './westVirginiaEfficiencySpending.js';

const directories = `<table><tr>${[
  'Good or Services', 'Contract # and Change Orders', 'Ordering Instructions',
  'Other Attachments', 'Awarded Vendor', 'Mandatory (M) or Permissive (P)',
  '2 CFR Compliant (Y/N)', 'Expiration Date', 'Status (expiring within 90 days)',
].map((value) => `<td>${value}</td>`).join('')}</tr>
<tr><td>Two contract IDs</td><td>
  <a href="ABC24A.pdf" title="New Contract for ABC24A">ABC24A</a>
  <a href="ABC24A_02.pdf" title="Change Order 2 for ABC24B">Change Order 2</a>
  <a href="ABC24A_01.pdf" title="Change Order 1 for ABC24A">Change Order 1</a>
  <a href="ABC24B.pdf" title="New Contract for ABC24B">ABC24B</a>
</td><td></td><td></td><td>Unassigned Group LLC</td><td>M</td><td>N</td>
<td>08/02/2027 (ABC24A)<br>07/01/2027 (ABC24B)</td><td>N/A</td></tr>
<tr><td>One contract ID</td><td><a href="XYZ24.pdf" title="New Contract for XYZ24">XYZ24</a></td>
<td></td><td></td><td>Example Person</td><td>P</td><td>Y</td><td>11/30/2026</td><td>Contract Renewed</td></tr>
<tr><td>One contract ID</td><td><a href="VW24.pdf" title="New Contract for VW24">VW24</a></td>
<td></td><td></td><td>Example &amp; Company</td><td>P</td><td>Y</td><td>12/31/2026</td><td>N/A</td></tr>
</table>`;

test('WV directory matches all numbered links and associates explicit dates and change orders', () => {
  const parsed = parseWestVirginiaContractDirectory(directories);
  assert.equal(parsed.publishedContractCount, 4);
  assert.equal(parsed.publishedChangeOrderCount, 2);
  assert.deepEqual(parsed.records.map((row) => [
    row.contract_id, row.amendment_number, row.end_date, row.renewal_number,
    row.vendor_label, row.procurement_method,
  ]), [
    ['ABC24A', 2, '2027-08-02', null, null, null],
    ['ABC24B', 0, '2027-07-01', null, null, null],
    ['XYZ24', 0, '2026-11-30', 1, null, null],
    ['VW24', 0, '2026-12-31', null, 'Example & Company', null],
  ]);
});

test('WV directory rejects repeated changes and ambiguous contract expiration dates', () => {
  assert.throws(() => parseWestVirginiaContractDirectory(
    directories.replace('Change Order 1 for ABC24A">Change Order 1', 'Change Order 2 for ABC24A">Change Order 2'),
  ), /change-order link/);
  assert.throws(() => parseWestVirginiaContractDirectory(
    directories.replace('07/01/2027 (ABC24B)', '07/01/2027 (ABC24A)'),
  ), /ambiguous contract expiration/);
});

function mockWestVirginiaSpending({ annualTotal = 140.15 }: { annualTotal?: number } = {}) {
  const requestUris: string[] = [];
  const archiveUris: string[] = [];
  const report = {
    id: 52532,
    transaction_id: 'c4071136-ac3b-49f4-932a-b9fc4ac5046a',
    data_updated_at: '2026-11-22T08:46:10Z',
    properties: { grid_state_id: '92FFA6FF37AE8F981BEA2B70E718C3AF' },
  };
  const grid = { grid_state: { query: { filter: {
    vendor_name: { notnull: true },
    t_1178799a08ec4fdb82b16376d14eb1cf_0_name: { ne: 'Internal Transfers' },
    transaction_type: { contains: 'Expense' },
    transaction_date: {},
  } } } };
  const group = (idKey: string, id: string, count: number, total: string) => ({ [idKey]: id, count, total });
  const read = (transactions: object[], time: object) => ({
    transactions: [{ transactions, remaining: 0, total_count_estimate: transactions.length, ...time }],
  });
  function response(uri: string, init?: RequestInit): object {
    if (uri.includes('/reports/')) return report;
    if (uri.includes('/grid_state/')) return grid;
    const body = JSON.parse(String(init?.body));
    const fiscalYear = Number(body.filter.fy_dc.eq);
    if (uri.includes('/total/')) return { count: 28, total: annualTotal };
    if (body.group_by_month) return read([
      group('dept_cd', 'ONE', 20, '120.0500'), group('dept_cd', 'TWO', 8, '20.1000'),
    ], { year: fiscalYear, month: 6 });
    const weekly = !!body.filter.chk_eft_dt;
    const id = body.group === 'ocls_cd' ? 'ASST' : 'ONE';
    return read([
      group(body.group, id, weekly ? 11 : 28, weekly ? '50.0000' : '140.1500'),
    ], { fiscal_year: fiscalYear });
  }
  const client = {
    async FetchJson<Result>(uri: string, init?: RequestInit) {
      requestUris.push(uri);
      const json = response(uri, init);
      return { json: json as Result, bytes: Buffer.from(JSON.stringify(json)), finalUri: uri };
    },
  } as GovernedHttpClient;
  const context: EfficiencyStageContext = {
    client,
    archive: async (uri) => {
      archiveUris.push(uri);
      return 'psa-object';
    },
  };
  return { context, requestUris, archiveUris };
}

test('WV checkbook gates on exact controls and withholds small monthly and complementary weekly groups', async () => {
  const { context, requestUris, archiveUris } = mockWestVirginiaSpending();
  const stage = await stageWestVirginiaSpending(context);
  assert.equal(stage.reconciled, true, stage.reason);
  assert.equal(stage.asOfDate, '2026-11-22');
  assert.deepEqual(requestUris, archiveUris);
  assert.match(stage.reason, /140 vendor payment postings and 700\.75 dollars/);
  const monthly = stage.rows.dso_state_spending_month;
  assert.equal(monthly.length, 5);
  assert.deepEqual(monthly.map((row) => row.fiscal_year), [2022, 2023, 2024, 2025, 2026]);
  assert.ok(monthly.every((row) => row.amount === '120.05' && row.agency_code === 'ONE' &&
    row.payment_count === 20 && row.fiscal_month === 12 && row.last_week_amount === null &&
    row.last_week_payment_count === null));
});

test('WV checkbook returns a Gap without staged rows on a one-cent control mismatch', async () => {
  const { context } = mockWestVirginiaSpending({ annualTotal: 140.16 });
  const stage = await stageWestVirginiaSpending(context);
  assert.equal(stage.reconciled, false);
  assert.match(stage.reason, /FY2022 object class slice differs/);
  assert.ok(stage.unblock);
  assert.deepEqual(stage.rows, {});
});
