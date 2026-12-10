import { EFFICIENCY_STAGE_RULES } from './efficiencyStageRules.js';
import { createHash } from 'node:crypto';
import type { EfficiencyStage, EfficiencyStageContext } from './efficiencyStage.js';
import { ParseCsvRecords } from './operationalPublicSources.js';

const base = 'https://secure2.kentucky.gov/TransparencyWebApi/v1/';
const today = () => new Date().toISOString().slice(0, 10);
const code = (input: unknown) => (/^[A-Z0-9][A-Z0-9.-]{0,39}$/i.test(String(input ?? '')) ? String(input) : '');

async function readCsv(ctx: EfficiencyStageContext, path: string, params: Record<string, string>) {
  const url = base + path + '?' + new URLSearchParams(params);
  const response = await ctx.client.FetchBytes(url);
  await ctx.archive(url, response.bytes);
  return ParseCsvRecords(response.bytes.toString('utf8').replace(/^\uFEFF/, ''));
}

function cents(raw: string) {
  if (!/^-?\d+(?:\.\d{1,2}0*)?$/.test(raw)) throw new Error('Unrecognized Kentucky amount precision.');
  const n = Math.round(Number(raw) * 100);
  if (!Number.isSafeInteger(n)) throw new Error('Kentucky amount exceeds exact cent precision.');
  return n;
}
type Cell = { amount: number; count: number; week: number; weekCount: number };
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const serviceDate = (iso: string) => iso.slice(5, 7) + '/' + iso.slice(8, 10) + '/' + iso.slice(0, 4);

export async function stageKentuckySpending(ctx: EfficiencyStageContext): Promise<EfficiencyStage> {
  const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-spending-ky'];
  const year = new Date().getUTCFullYear() - (new Date().getUTCMonth() < 6 ? 1 : 0);
  const cells = new Map<string, Cell>();
  const bands = new Map<string, number>();
  let postings = 0;
  let controlTotal = 0;
  for (let fy = year; fy > year - ruleParameters.closedFiscalYears; fy--) {
    const control = await readCsv(ctx, 'SpendingDownload', { requestYear: String(fy) });
    if (!control.length || control.some((r) => r.fiscalyear !== String(fy)))
      throw new Error('Kentucky annual control is missing or its fiscal-year field changed.');
    const ledger = new Map<string, number>();
    const depts = new Set<string>();
    for (const r of control) {
      if (!code(r.departmentcode) || !code(r.objectcode))
        throw new Error('Kentucky control contains an unkeyed amount.');
      depts.add(r.departmentcode);
      const key = r.departmentcode + '|' + r.objectcode;
      ledger.set(key, (ledger.get(key) ?? 0) + cents(r.totalpurchases));
      controlTotal += cents(r.totalpurchases);
    }
    for (const agency of depts) {
      const windows = [[Date.UTC(fy - 1, 6, 1), Date.UTC(fy, 5, 30)]];
      while (windows.length) {
        const [start, end] = windows.pop()!;
        const rows = await readCsv(ctx, 'SpendingVendorDetailExtract', {
          requestYear: String(fy),
          departmentCode: agency,
          beginDate: serviceDate(date(start)),
          endDate: serviceDate(date(end)),
        });
        if (rows.length >= 10000) {
          if (start === end) throw new Error('A Kentucky department exceeds the detail cap within one day.');
          const mid = start + Math.floor((end - start) / 86400000 / 2) * 86400000;
          windows.push([mid + 86400000, end], [start, mid]);
          continue;
        }
        for (const r of rows) {
          const day = r.dateofservice?.slice(0, 10);
          if (
            r.departmentcode !== agency ||
            Number(r.fiscalyear) !== fy ||
            !day ||
            day < date(start) ||
            day > date(end) ||
            !code(r.classcode) ||
            !code(r.objectcode)
          )
            throw new Error(
              'Kentucky detail is outside its requested department/date slice or lacks an accounting key.',
            );
          const value = cents(r.amount);
          const key = agency + '|' + r.objectcode;
          ledger.set(key, (ledger.get(key) ?? 0) - value);
          const month = ((Number(day.slice(5, 7)) + 5) % 12) + 1;
          const cellKey = [agency, fy, month, r.classcode].join('|');
          const cell = cells.get(cellKey) ?? { amount: 0, count: 0, week: 0, weekCount: 0 };
          cell.amount += value;
          cell.count++;
          postings++;
          if (month === ruleParameters.finalWeekFiscalMonth && Number(day.slice(8)) >= ruleParameters.finalWeekStartDay) {
            cell.week += value;
            cell.weekCount++;
          }
          cells.set(cellKey, cell);
          if (value > 0) {
            const bandKey = [agency, fy, Math.floor(value / (ruleParameters.paymentBandDollars * 100)) * ruleParameters.paymentBandDollars].join('|');
            bands.set(bandKey, (bands.get(bandKey) ?? 0) + 1);
          }
        }
      }
      const differences = [...ledger].filter(([key, v]) => key.startsWith(agency + '|') && Math.abs(v) > ruleParameters.departmentObjectToleranceCents);
      if (differences.length)
        return {
          ruleParameters,
          reconciled: false,
          rows: {},
          asOfDate: today(),
          reason: `FY${fy}, department ${agency}: ${differences.length} object totals differ between the annual ledger and dated detail. Largest absolute difference $${(Math.max(...differences.map(([, v]) => Math.abs(v))) / 100).toFixed(2)}.`,
          unblock:
            'Obtain matching service-date and ledger-period definitions and a publisher control over the same payment population.',
        };
    }
  }
  const monthRows = [...cells]
    .filter(([, c]) => c.count >= ruleParameters.minimumPaymentCount)
    .map(([key, c]) => {
      const [agency, year, month, object] = key.split('|');
      const safeWeek =
        Number(month) === ruleParameters.finalWeekFiscalMonth &&
        (c.weekCount === 0 || c.weekCount >= ruleParameters.minimumPaymentCount) &&
        (c.count === c.weekCount || c.count - c.weekCount >= ruleParameters.minimumPaymentCount);
      return {
        state_code: 'KY',
        agency_code: agency,
        fiscal_year: +year,
        fiscal_month: +month,
        object_class: object,
        amount: c.amount / 100,
        payment_count: c.count,
        last_week_amount: safeWeek ? c.week / 100 : null,
        last_week_payment_count: safeWeek ? c.weekCount : null,
      };
    });
  return {
    ruleParameters,
    reconciled: true,
    rows: {
      dso_state_spending_month: monthRows,
      dso_state_payment_band_year: [...bands]
        .filter(([, n]) => n >= ruleParameters.minimumPaymentCount)
        .map(([key, payment_count]) => {
          const [agency_code, fy, lower] = key.split('|');
          return {
            state_code: 'KY',
            agency_code,
            fiscal_year: +fy,
            band_lower: +lower,
            band_upper: +lower + ruleParameters.paymentBandDollars,
            payment_count,
          };
        }),
    },
    asOfDate: today(),
    reason: `${postings} detail postings matched annual department/object controls totaling $${(controlTotal / 100).toFixed(2)}.`,
    unblock: '',
  };
}

export async function stageKentuckyContracts(ctx: EfficiencyStageContext): Promise<EfficiencyStage> {
  const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-contracts-ky'];
  const url = base + 'Contract/GetContracts';
  const records = new Map<string, Record<string, unknown>>();
  const sourceLines = new Set<string>();
  let expected = 0;
  let offset = 0;
  do {
    const response = await ctx.client.FetchJson<{
      success: boolean;
      rowCount: number;
      contractArray: Record<string, unknown>[];
    }>(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        wildCardText: '',
        beginAmount: null,
        endAmount: null,
        beginDate: null,
        endDate: null,
        judicialBranch: true,
        exectutiveBranch: true,
        departmentCodes: [],
        categoryCodes: [],
        sortExpression: '',
        maxRows: 1000,
        startIndex: offset,
      }),
    });
    await ctx.archive(url, response.bytes);
    const j = response.json;
    if (
      !j.success ||
      !Number.isInteger(j.rowCount) ||
      j.rowCount <= 0 ||
      !Array.isArray(j.contractArray) ||
      !j.contractArray.length ||
      (expected > 0 && Math.abs(expected - j.rowCount) > ruleParameters.rowCountTolerance)
    )
      throw new Error('Kentucky contract count changed or the page is incomplete.');
    expected = j.rowCount;
    for (const r of j.contractArray) {
      const id = [r.documentCode, r.documentDepartmentCode, r.documentID].map(code);
      if (id.includes('') || r.documentVersionNumber == null || !/^\d+$/.test(String(r.documentVersionNumber)))
        throw new Error('Kentucky contract has an unsupported identifier or version.');
      const version = String(r.documentVersionNumber);
      const key = [...id, version].join('|');
      const signature = createHash('sha256').update(JSON.stringify(r)).digest('hex');
      if (sourceLines.has(signature))
        throw new Error('Kentucky paged contract results contain an identical repeated source line.');
      sourceLines.add(signature);
      const record = {
        state_code: 'KY',
        contract_id: id.join('-'),
        version,
        agency_code: id[1],
        procurement_method: code(r.procurementTypeID) || null,
        procurement_authority: code(r.citedAuthority) || null,
        amendment_number: Number(version),
        renewal_number: null,
        original_value: null,
        current_value: r.documentActualAmount ?? null,
        start_date: String(r.effectiveBeginDate ?? '').slice(0, 10) || null,
        end_date: String(r.effectiveEndDate ?? '').slice(0, 10) || null,
        vendor_label: null,
      };
      if (records.has(key) && JSON.stringify(records.get(key)) !== JSON.stringify(record))
        throw new Error('Kentucky contract version lines disagree on a contract-level attribute.');
      records.set(key, record);
    }
    offset += j.contractArray.length;
  } while (offset < expected);
  if (Math.abs(sourceLines.size - expected) > ruleParameters.rowCountTolerance)
    throw new Error('Kentucky unique contract versions differ from the published record count.');
  return {
    ruleParameters,
    reconciled: true,
    rows: { dso_state_contract_version: [...records.values()] },
    asOfDate: today(),
    reason: `${records.size} contract versions from ${sourceLines.size} distinct publisher lines matched the search control.`,
    unblock: '',
  };
}
