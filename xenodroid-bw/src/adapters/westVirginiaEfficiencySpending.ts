import { EFFICIENCY_STAGE_RULES } from './efficiencyStageRules.js';
import type { EfficiencyStage, EfficiencyStageContext } from './efficiencyStage.js';

const CHECKBOOK = 'https://westvirginia.opengov.com';
const VENDOR_PAYMENTS_REPORT = `${CHECKBOOK}/api/v1/reports/52532`;
const UNBLOCK = 'Obtain a publisher-supported vendor-payment read with matching counts and dollar controls from the West Virginia State Auditor, then reload the complete fiscal-year slice.';
const GROUP_LIMIT = 200;
const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-spending-wv'];

const VENDOR_PAYMENT_FILTER = {
  vendor_name: { notnull: true },
  t_1178799a08ec4fdb82b16376d14eb1cf_0_name: { ne: 'Internal Transfers' },
  transaction_type: { contains: 'Expense' },
};

type Filter = Record<string, Record<string, string | string[] | boolean>>;
type SourceGroup = {
  dept_cd?: string;
  ocls_cd?: string;
  count: number;
  total: string;
};
type SourcePartition = {
  year?: number;
  month?: number;
  fiscal_year?: number;
  remaining: number;
  total_count_estimate: number;
  transactions: SourceGroup[];
};
type GroupRead = { transactions: SourcePartition[] };
type Control = { count: number; cents: bigint };
type MonthlyGroup = Control & { agency: string; month: number };

function parseCents(amount: string | number): bigint {
  const text = typeof amount === 'number' && Number.isFinite(amount) ? String(amount) : amount;
  const match = typeof text === 'string' ? /^(-?)(\d+)(?:\.(\d{1,2})0*)?$/.exec(text) : null;
  if (!match) throw new Error('The checkbook reported a value outside its dollar-and-cent precision.');
  const [, sign, dollars, fraction = ''] = match;
  const cents = BigInt(dollars) * 100n + BigInt(fraction.padEnd(2, '0'));
  return sign ? -cents : cents;
}

function formatCents(cents: bigint): string {
  const amount = cents < 0n ? -cents : cents;
  return `${cents < 0n ? '-' : ''}${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`;
}

function readControl(count: number, amount: number | string | null): Control {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('The checkbook response does not contain a valid payment count.');
  }
  if (count === 0 && amount === null) return { count, cents: 0n };
  if (amount === null) throw new Error('The checkbook reported payments without a dollar total.');
  return { count, cents: parseCents(amount) };
}

function sumControls(rows: Iterable<Control>): Control {
  const sum = { count: 0, cents: 0n };
  for (const row of rows) {
    sum.count += row.count;
    sum.cents += row.cents;
  }
  return sum;
}

function assertControlsMatch(expected: Control, actual: Control, slice: string) {
  if (Math.abs(expected.count - actual.count) > ruleParameters.paymentCountTolerance
      || expected.cents - actual.cents > BigInt(ruleParameters.amountToleranceCents)
      || actual.cents - expected.cents > BigInt(ruleParameters.amountToleranceCents)) {
    throw new Error(`The ${slice} slice differs from its checkbook control. Published: ${expected.count} postings and ${formatCents(expected.cents)} dollars. Staged: ${actual.count} postings and ${formatCents(actual.cents)} dollars.`);
  }
}

async function readArchivedJson<Result>(
  context: EfficiencyStageContext,
  uri: string,
  body?: object,
): Promise<Result> {
  const response = await context.client.FetchJson<Result>(uri, body ? {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  } : undefined);
  await context.archive(response.finalUri, response.bytes);
  return response.json;
}

function objectClass(group: SourceGroup): string {
  const objectCode = group.ocls_cd;
  if (!objectCode || !/^[A-Z0-9]{1,12}$/.test(objectCode)) {
    throw new Error('A checkbook object class has an unrecognized code.');
  }
  return objectCode;
}

function agency(group: SourceGroup): string {
  const agencyCode = group.dept_cd;
  if (!agencyCode || !/^[A-Z0-9]{1,12}$/.test(agencyCode)) {
    throw new Error('A checkbook agency has an unrecognized code.');
  }
  return agencyCode;
}

function readGroupedControls(
  rows: SourceGroup[],
  readCode: (row: SourceGroup) => string,
): Map<string, Control> {
  const groups = new Map<string, Control>();
  for (const group of rows) {
    const key = readCode(group);
    if (groups.has(key)) throw new Error('The checkbook repeated a grouped payment key.');
    groups.set(key, readControl(group.count, group.total));
  }
  return groups;
}

async function readCheckbookGroups(
  context: EfficiencyStageContext,
  uri: string,
  filter: Filter,
  fiscalYear: number,
  group: 'ocls_cd' | 'dept_cd',
  timeGrain: 'fiscal_year' | 'month',
): Promise<SourcePartition[]> {
  const read = await readArchivedJson<GroupRead>(context, uri, {
    filter,
    fields: ['posting_amount'],
    group,
    sort: [{ posting_amount_sum: 'desc' }],
    [`group_by_${timeGrain}`]: {
      column: 'transaction_date',
      fiscal_year_start_month: 7,
      fiscal_year: fiscalYear - 1,
    },
    offset: 0,
    limit: GROUP_LIMIT,
  });
  if (!Array.isArray(read.transactions) || read.transactions.some((partition) =>
    !Array.isArray(partition.transactions)
    || partition.remaining !== 0
    || partition.total_count_estimate !== partition.transactions.length)) {
    throw new Error('The checkbook did not return a complete set of grouped payment rows.');
  }
  if (timeGrain === 'fiscal_year' &&
      (read.transactions.length > 1 || read.transactions.some((partition) => partition.fiscal_year !== fiscalYear))) {
    throw new Error('The checkbook returned a fiscal-year partition outside the requested slice.');
  }
  return read.transactions;
}

function readMonthlyGroups(partitions: SourcePartition[], fiscalYear: number): MonthlyGroup[] {
  const visitedMonths = new Set<number>();
  const rows: MonthlyGroup[] = [];
  for (const partition of partitions) {
    const month = partition.month ?? 0;
    const calendarYear = month >= 7 ? fiscalYear - 1 : fiscalYear;
    const fiscalMonth = (month + 5) % 12 + 1;
    if (!Number.isInteger(month) || month < 1 || month > 12 || partition.year !== calendarYear
        || visitedMonths.has(fiscalMonth)) {
      throw new Error('The checkbook returned repeated or out-of-range fiscal months.');
    }
    visitedMonths.add(fiscalMonth);
    for (const [agencyCode, control] of readGroupedControls(partition.transactions, agency)) {
      rows.push({ ...control, agency: agencyCode, month: fiscalMonth });
    }
  }
  return rows;
}

function juneWeekFilter(fiscalYear: number): Filter {
  // The publisher's Check/EFT Date column is text. Its schema and transaction
  // pages show both US-style date text and ISO-style date with a time suffix.
  const dates = Array.from({ length: 7 }, (_, offset) => ruleParameters.finalWeekStartDay + offset).flatMap((day) => [
    `06 ${day} ${fiscalYear}`, `${fiscalYear}-06-${day} 00:00:00`,
  ]);
  return { per_dc: { eq: String(ruleParameters.finalWeekFiscalMonth) }, chk_eft_dt: { in: dates } };
}

function groupFilter(filter: Filter, objectCode: string): Filter {
  return { ...filter, ocls_cd: { eq: objectCode } };
}

function stableFilter(value: Record<string, unknown>): string {
  return JSON.stringify(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}

type Report = { id: number; transaction_id: string; data_updated_at: string; properties: { grid_state_id: string } };

export async function stageWestVirginiaSpending(context: EfficiencyStageContext): Promise<EfficiencyStage> {
  let asOfDate = '';
  try {
    const report = await readArchivedJson<Report>(context, VENDOR_PAYMENTS_REPORT);
    const updated = new Date(report.data_updated_at);
    const gridId = report.properties?.grid_state_id;
    if (report.id !== 52532 || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(report.transaction_id)
        || !/^[\da-f]{32}$/i.test(gridId) || !Number.isFinite(updated.getTime())) {
      throw new Error('The West Virginia vendor payment report metadata changed.');
    }
    asOfDate = updated.toISOString().slice(0, 10);
    const grid = await readArchivedJson<{ grid_state: { query: { filter: Record<string, unknown> } } }>(
      context, `${CHECKBOOK}/api/v1/grid_state/${gridId}`,
    );
    const { transaction_date: dateFilter, ...publishedFilter } = grid.grid_state.query.filter;
    if (!dateFilter || Object.keys(dateFilter).length ||
        stableFilter(publishedFilter) !== stableFilter(VENDOR_PAYMENT_FILTER)) {
      throw new Error('The default West Virginia vendor payments filter changed.');
    }
    const root = `${CHECKBOOK}/api/transactions/v2`;
    const queryUri = `${root}/query/${report.transaction_id}`;
    const totalUri = `${root}/total/${report.transaction_id}`;
    const lastYear = updated.getUTCFullYear() - (updated.getUTCMonth() < 6 ? 1 : 0);
    const firstYear = lastYear - ruleParameters.closedFiscalYears + 1;
    const records: Record<string, unknown>[] = [];
    const sourceControls: Control[] = [];
    let suppressed = 0;
    for (let fiscalYear = firstYear; fiscalYear <= lastYear; fiscalYear += 1) {
      const filter: Filter = { ...VENDOR_PAYMENT_FILTER, fy_dc: { eq: String(fiscalYear) } };
      const published = await readArchivedJson<{ count: number; total: number | string | null }>(
        context, totalUri, { filter, fields: ['posting_amount'] },
      );
      const control = readControl(published.count, published.total);
      if (!control.count) throw new Error(`The FY${fiscalYear} checkbook control contains no postings.`);
      const [annual] = await readCheckbookGroups(context, queryUri, filter, fiscalYear, 'ocls_cd', 'fiscal_year');
      const classControls = readGroupedControls(annual?.transactions ?? [], objectClass);
      assertControlsMatch(control, sumControls(classControls.values()), `FY${fiscalYear} object class`);
      const weekFilter = { ...filter, ...juneWeekFilter(fiscalYear) };
      const [week] = await readCheckbookGroups(context, queryUri, weekFilter, fiscalYear, 'ocls_cd', 'fiscal_year');
      const weekControls = readGroupedControls(week?.transactions ?? [], objectClass);
      for (const classCode of weekControls.keys()) {
        if (!classControls.has(classCode)) throw new Error('A final-week object class has no annual counterpart.');
      }
      for (const [classCode, classControl] of classControls) {
        const partitions = await readCheckbookGroups(
          context, queryUri, groupFilter(filter, classCode), fiscalYear, 'dept_cd', 'month',
        );
        const monthly = readMonthlyGroups(partitions, fiscalYear);
        assertControlsMatch(classControl, sumControls(monthly), `FY${fiscalYear} ${classCode}`);
        const finalWeekControl = weekControls.get(classCode);
        const weekly = finalWeekControl ? await readCheckbookGroups(
          context, queryUri, groupFilter(weekFilter, classCode), fiscalYear, 'dept_cd', 'fiscal_year',
        ) : [];
        const weeklyByAgency = readGroupedControls(weekly[0]?.transactions ?? [], agency);
        assertControlsMatch(finalWeekControl ?? { count: 0, cents: 0n }, sumControls(weeklyByAgency.values()), `FY${fiscalYear} ${classCode} final week`);
        const juneByAgency = new Map(monthly.filter((row) => row.month === ruleParameters.finalWeekFiscalMonth).map((row) => [row.agency, row]));
        for (const [agencyCode, weeklyControl] of weeklyByAgency) {
          const june = juneByAgency.get(agencyCode);
          if (!june || weeklyControl.count > june.count) {
            throw new Error('A final-week payment group exceeds its June payment group.');
          }
        }
        for (const row of monthly) {
          if (row.count < ruleParameters.minimumPaymentCount) {
            suppressed += 1;
            continue;
          }
          const lastWeek = weeklyByAgency.get(row.agency) ?? { count: 0, cents: 0n };
          const nonWeekCount = row.count - lastWeek.count;
          const weekAmountIsPublishable = row.month === ruleParameters.finalWeekFiscalMonth &&
            (lastWeek.count === 0 || lastWeek.count >= ruleParameters.minimumPaymentCount) &&
            (nonWeekCount === 0 || nonWeekCount >= ruleParameters.minimumPaymentCount);
          records.push({
            state_code: 'WV',
            agency_code: row.agency,
            fiscal_year: fiscalYear,
            fiscal_month: row.month,
            object_class: classCode,
            amount: formatCents(row.cents),
            payment_count: row.count,
            last_week_amount: weekAmountIsPublishable ? formatCents(lastWeek.cents) : null,
            last_week_payment_count: weekAmountIsPublishable ? lastWeek.count : null,
          });
        }
      }
      sourceControls.push(control);
    }
    const finalReport = await readArchivedJson<Report>(context, VENDOR_PAYMENTS_REPORT);
    if (finalReport.data_updated_at !== report.data_updated_at || finalReport.transaction_id !== report.transaction_id
        || finalReport.properties.grid_state_id !== gridId) {
      throw new Error('The checkbook refreshed while fiscal-year slices were being loaded.');
    }
    const controls = sumControls(sourceControls);
    return {
      rows: { dso_state_spending_month: records },
      ruleParameters,
      reconciled: true,
      reason: `FY${firstYear}–${lastYear} totals matched ${controls.count} vendor payment postings and ${formatCents(controls.cents)} dollars. Staged ${records.length} monthly groups after withholding ${suppressed} small cells.`,
      unblock: '',
      asOfDate,
    };
  } catch (error) {
    return {
      rows: {},
      ruleParameters,
      reconciled: false,
      reason: error instanceof Error ? error.message : 'The vendor payment history could not be staged.',
      unblock: UNBLOCK,
      asOfDate,
    };
  }
}
