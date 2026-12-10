import { EFFICIENCY_STAGE_RULES } from './efficiencyStageRules.js';
import { createInterface } from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { crc32, createInflateRaw } from 'node:zlib';
import AdmZip from 'adm-zip';
import { RedactCredentialedUri } from '../atoms/GovernedHttpClient.js';
import type { EfficiencyStage, EfficiencyStageContext } from './efficiencyStage.js';

export const FLORIDA_PAYMENT_INDEX = 'https://www.myfloridacfo.com/transparency/vendorpayments';
const FLORIDA_PAYMENT_INQUIRY = 'https://fs.fldfs.com/dispub2/newvpymt4.shtml';
export const FLORIDA_CONTRACT_SEARCH = 'https://facts.fldfs.com/Search/ContractSearch.aspx';
const FLORIDA_CONTRACT_TERMS = 'https://facts.fldfs.com/Search/SearchTerms.aspx';
const FLORIDA_CONTRACT_CONTROLS = 'https://facts.fldfs.com/Charts/Top5ByAgency.aspx';

const PAYMENT_UNBLOCK = 'Obtain annual Florida DFS vendor-payment row counts or dollar controls with the same coverage as the published ZIPs, and confirm the payment-date and object-code fields.';
const CONTRACT_UNBLOCK = 'Obtain a Florida DFS FACTS extract with matching record counts, version and award-method fields through an authorized delivery channel.';
const PAYMENT_ZIP_LINK = /href=["']([^"']*\/fy(\d{4})-vendor-payments\.zip(?:\?sfvrsn=[\w-]+)?)["']/gi;
const FIELD_COUNT = 20;

type Payment = { agency: string; object: string; fiscalMonth: number; day: number; cents: bigint };
type MonthlyPaymentGroup = {
  agency: string;
  object: string;
  fiscalMonth: number;
  count: number;
  cents: bigint;
  lastWeekCount: number;
  lastWeekCents: bigint;
};

function formatCents(value: bigint) {
  const magnitude = (value < 0n ? -value : value).toString().padStart(3, '0');
  return `${value < 0n ? '-' : ''}${magnitude.slice(0, -2)}.${magnitude.slice(-2)}`;
}

function parsePayment(row: string, fiscalYear: number): Payment | undefined {
  const fields = row.split('|');
  if (fields.length !== FIELD_COUNT || Number(fields[0]) !== fiscalYear) return;
  const agency = fields[8].trim();
  const object = fields[17].trim();
  const date = fields[12].trim();
  const amount = /^([+-])([0-9]+)\.([0-9]{2})$/.exec(fields[19].trim());
  if (!/^\d{6}$/.test(agency) || !/^\d{6}$/.test(object) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !amount) return;
  const time = Date.parse(date);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) return;
  const month = Number(date.slice(5, 7));
  const dateFiscalYear = Number(date.slice(0, 4)) + (month >= 7 ? 1 : 0);
  if (dateFiscalYear !== fiscalYear) return;
  const fiscalMonth = (month + 5) % 12 + 1;
  const cents = BigInt(`${amount[2]}${amount[3]}`) * (amount[1] === '-' ? -1n : 1n);
  return { agency, object, fiscalMonth, day: Number(date.slice(8, 10)), cents };
}

async function* readCheckedArchiveLines(entry: AdmZip.IZipEntry) {
  if (entry.header.encrypted || ![0, 8].includes(entry.header.method)) {
    throw new Error('The annual vendor-payment ZIP uses an unsupported compression method.');
  }
  let size = 0;
  let checksum = 0;
  const integrity = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.byteLength;
      checksum = crc32(chunk, checksum);
      if (size > entry.header.size) {
        callback(new Error('The annual vendor-payment ZIP exceeded its declared uncompressed size.'));
        return;
      }
      callback(null, chunk);
    },
  });
  const compressed = Readable.from([entry.getCompressedData()]);
  const stream = entry.header.method === 8 ? compressed.pipe(createInflateRaw()) : compressed;
  // Settle parsing and compression errors through the same promise chain.
  stream.on('error', (error) => integrity.destroy(error));
  const lines = createInterface({ input: stream.pipe(integrity), crlfDelay: Infinity });
  try {
    for await (const line of lines) yield line;
  } finally {
    lines.close();
    stream.destroy();
    compressed.destroy();
  }
  if (size !== entry.header.size || (checksum >>> 0) !== (entry.header.crc >>> 0)) {
    throw new Error('The annual vendor-payment ZIP failed its size or checksum check.');
  }
}

export async function stageFloridaPaymentZip(bytes: Buffer, fiscalYear: number) {
  const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-spending-fl'];
  const entries = new AdmZip(bytes).getEntries().filter((entry) => !entry.isDirectory);
  const entryNames = new Set(entries.map((entry) => entry.entryName.toLowerCase()));
  if (!entries.length || entryNames.size !== entries.length
    || entries.some((entry) => !/\.(?:txt|dat|csv)$/i.test(entry.entryName))) {
    throw new Error('The annual vendor-payment ZIP does not contain unique delimited data files.');
  }
  const groups = new Map<string, MonthlyPaymentGroup>();
  let count = 0;
  let cents = 0n;
  let rejected = 0;
  for (const entry of entries) {
    for await (const line of readCheckedArchiveLines(entry)) {
      if (!line) continue;
      const payment = parsePayment(line, fiscalYear);
      if (!payment) {
        rejected += 1;
        continue;
      }
      count += 1;
      cents += payment.cents;
      const key = `${payment.agency}/${payment.object}/${payment.fiscalMonth}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          agency: payment.agency, object: payment.object, fiscalMonth: payment.fiscalMonth,
          count: 0, cents: 0n, lastWeekCount: 0, lastWeekCents: 0n,
        };
        groups.set(key, group);
      }
      group.count += 1;
      group.cents += payment.cents;
      if (payment.fiscalMonth === ruleParameters.finalWeekFiscalMonth && payment.day >= ruleParameters.finalWeekStartDay) {
        group.lastWeekCount += 1;
        group.lastWeekCents += payment.cents;
      }
    }
  }
  const rows = [...groups.values()].filter((group) => group.count >= ruleParameters.minimumPaymentCount).map((group) => {
    const nonWeekCount = group.count - group.lastWeekCount;
    const publishWeek = group.fiscalMonth === ruleParameters.finalWeekFiscalMonth
      && (group.lastWeekCount === 0 || group.lastWeekCount >= ruleParameters.minimumPaymentCount)
      && (nonWeekCount === 0 || nonWeekCount >= ruleParameters.minimumPaymentCount);
    return {
      state_code: 'FL',
      agency_code: group.agency,
      fiscal_year: fiscalYear,
      fiscal_month: group.fiscalMonth,
      object_class: group.object,
      amount: formatCents(group.cents),
      payment_count: group.count,
      last_week_amount: publishWeek ? formatCents(group.lastWeekCents) : null,
      last_week_payment_count: publishWeek ? group.lastWeekCount : null,
    };
  });
  return { count, amount: formatCents(cents), rejected, rows, suppressed: groups.size - rows.length, files: entries.length, ruleParameters };
}

async function archivePublisherPage(context: EfficiencyStageContext, uri: string) {
  const response = await context.client.FetchText(uri);
  await context.archive(response.finalUri, response.bytes);
  return response;
}

export async function stageFloridaSpending(context: EfficiencyStageContext): Promise<EfficiencyStage> {
  const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-spending-fl'];
  const asOfDate = new Date().toISOString().slice(0, 10);
  try {
    const index = await archivePublisherPage(context, FLORIDA_PAYMENT_INDEX);
    await archivePublisherPage(context, FLORIDA_PAYMENT_INQUIRY);
    const closedYear = Number(asOfDate.slice(0, 4)) - (Number(asOfDate.slice(5, 7)) < 7 ? 1 : 0);
    const latest = [...index.text.matchAll(PAYMENT_ZIP_LINK)]
      .map((match) => ({ uri: new URL(match[1], index.finalUri), year: Number(match[2]) }))
      .filter(({ uri, year }) => uri.protocol === 'https:'
        && /^(?:www\.)?myfloridacfo\.com$/i.test(uri.hostname) && year <= closedYear)
      .sort((first, second) => second.year - first.year)[0];
    if (!latest) throw new Error('The published Florida DFS index has no closed-year vendor-payment ZIP.');

    const zip = await context.client.FetchBytes(latest.uri.href, { headers: { Accept: 'application/zip' } });
    await context.archive(zip.finalUri, zip.bytes);
    if (zip.status !== 200) throw new Error('The annual vendor-payment ZIP response did not contain the complete file.');
    const staged = await stageFloridaPaymentZip(zip.bytes, latest.year);

    // The annual ZIP page publishes download sizes and the inquiry exposes
    // filtered payment detail. Neither supplies a statewide closed-year
    // count or amount tied to the ZIP's exact coverage.
    const reason = `FY${latest.year} vendor-payment ZIP retained and validated for archive integrity across ${staged.files} files. ${staged.count} payment lines parsed, ${staged.rejected} rejected. A matching published statewide control total was unavailable.`;
    return { rows: {}, ruleParameters, reconciled: false, reason, unblock: PAYMENT_UNBLOCK, asOfDate };
  } catch (error) {
    const reason = error instanceof Error ? RedactCredentialedUri(error.message) : 'Florida vendor-payment archive staging failed.';
    return { rows: {}, ruleParameters, reconciled: false, reason, unblock: PAYMENT_UNBLOCK, asOfDate };
  }
}

export async function stageFloridaContracts(context: EfficiencyStageContext): Promise<EfficiencyStage> {
  const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-contracts-fl'];
  const asOfDate = new Date().toISOString().slice(0, 10);
  try {
    const search = await archivePublisherPage(context, FLORIDA_CONTRACT_SEARCH);
    await archivePublisherPage(context, FLORIDA_CONTRACT_TERMS);
    await archivePublisherPage(context, FLORIDA_CONTRACT_CONTROLS);
    const reason = /By using this Search you agree to/i.test(search.text)
      ? 'Submitting the FACTS search indicates agreement to its terms. A reconciled publisher extract was unavailable.'
      : 'The FACTS search disclosure changed. A reconciled publisher extract was unavailable.';
    return { rows: {}, ruleParameters, reconciled: false, reason, unblock: CONTRACT_UNBLOCK, asOfDate };
  } catch (error) {
    const reason = error instanceof Error ? RedactCredentialedUri(error.message) : 'The Florida contract coverage pages were unavailable.';
    return { rows: {}, ruleParameters, reconciled: false, reason, unblock: CONTRACT_UNBLOCK, asOfDate };
  }
}
