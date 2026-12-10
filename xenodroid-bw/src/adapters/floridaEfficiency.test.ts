import assert from 'node:assert/strict';
import { test } from 'node:test';
import AdmZip from 'adm-zip';
import type { EfficiencyStageContext } from './efficiencyStage.js';
import { stageFloridaContracts, stageFloridaPaymentZip, stageFloridaSpending } from './floridaEfficiency.js';

const payment = (date = '2026-06-24', amount = '+0000000096.00', agency = '640000') => [
  '2026', 'F', 'XXXXX0000', 'withheld fixture label', 'withheld fixture address', '', '', '',
  agency, 'Agency label', 'DOC-01', '12', date, 'V0001', '850', '2454515', '300834600', '132000', 'Object label', amount,
].join('|');
function zipPayments(lines: string[]) {
  const archive = new AdmZip();
  const midpoint = Math.ceil(lines.length / 2);
  archive.addFile('FY20261.txt', Buffer.from(lines.slice(0, midpoint).join('\r\n')));
  if (midpoint < lines.length) {
    archive.addFile('FY20262.txt', Buffer.from(lines.slice(midpoint).join('\r\n')));
  }
  return archive.toBuffer();
}

test('stages signed payment totals at monthly grain and suppresses small groups and complements', async () => {
  const input = [
    ...Array.from({ length: 11 }, () => payment('2026-06-25')),
    ...Array.from({ length: 11 }, () => payment('2026-06-08', '-0000000001.05')),
    ...Array.from({ length: 10 }, () => payment('2025-07-10')),
    ...Array.from({ length: 2 }, () => payment('2026-06-20', '+0000000001.00', '650000')),
    ...Array.from({ length: 11 }, () => payment('2026-06-27', '+0000000001.00', '650000')),
    payment('2026-02-30'),
  ];
  const staged = await stageFloridaPaymentZip(zipPayments(input), 2026);
  assert.equal(staged.count, 45);
  assert.equal(staged.rejected, 1);
  assert.equal(staged.suppressed, 1);
  assert.equal(staged.files, 2);
  assert.deepEqual(staged.rows[0], {
    state_code: 'FL', agency_code: '640000', fiscal_year: 2026, fiscal_month: 12,
    object_class: '132000', amount: '1044.45', payment_count: 22,
    last_week_amount: '1056.00', last_week_payment_count: 11,
  });
  assert.equal(staged.rows[1].last_week_amount, null);
  assert.doesNotMatch(JSON.stringify(staged), /withheld fixture|DOC-01/);
});

test('archives the vendor payment index, inquiry page and real-format ZIP but withholds staged data without a matching control', async () => {
  const archives: string[] = [];
  const context = {
    client: {
      FetchText: async (uri: string) => {
        const text = '<a href="/data/fy2026-vendor-payments.zip?sfvrsn=revision_1">FY2026</a>';
        return { text, bytes: Buffer.from(text), finalUri: uri };
      },
      FetchBytes: async (uri: string) => ({ bytes: zipPayments([payment()]), finalUri: uri, status: 200 }),
    },
    archive: async (uri: string) => {
      archives.push(uri);
      return 'test-object';
    },
  } as unknown as EfficiencyStageContext;
  const result = await stageFloridaSpending(context);
  assert.equal(archives.length, 3);
  assert.match(archives[2], /\.zip\?sfvrsn=revision_1$/);
  assert.equal(result.reconciled, false);
  assert.deepEqual(result.rows, {});
  assert.match(result.reason, /1 payment lines parsed, 0 rejected/);
  assert.match(result.unblock, /same coverage/);
});

test('captures the FACTS disclosure and public coverage with GETs and emits a Gap', async () => {
  const pages: string[] = [];
  const archives: string[] = [];
  const context = {
    client: {
      FetchText: async (uri: string, init?: RequestInit) => {
        assert.equal(init, undefined);
        pages.push(uri);
        const text = 'By using this Search you agree to terms and conditions';
        return { text, bytes: Buffer.from(text), finalUri: uri };
      },
    },
    archive: async (uri: string) => {
      archives.push(uri);
      return 'test-object';
    },
  } as unknown as EfficiencyStageContext;
  const result = await stageFloridaContracts(context);
  assert.deepEqual(pages, archives);
  assert.equal(pages.length, 3);
  assert.equal(result.reconciled, false);
  assert.deepEqual(result.rows, {});
  assert.match(result.reason, /agreement to its terms/);
  assert.match(result.unblock, /authorized delivery channel/);
});
