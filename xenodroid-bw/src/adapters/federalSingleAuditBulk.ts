import { EFFICIENCY_STAGE_RULES } from './efficiencyStageRules.js';
import { ResolveChainLabel } from '../atoms/ChainLabelAtoms.js';
import type { EfficiencyStageContext } from './efficiencyStage.js';

export const FAC_BULK_CATALOGUE = 'https://www.fac.gov/data/download/current/';
const BY_AUDIT_YEAR = 'https://app.fac.gov/dissemination/public-data/gsa/audit-year';
const facRules = EFFICIENCY_STAGE_RULES['efficiency-load-fac-single-audits'];
const gapUnblock = 'Obtain complete audit-year general, award and finding CSVs from the Federal Audit Clearinghouse. Confirm statewide report identifiers and the published finding counts by award.';
const STATES = {
  AL: 'ALABAMA', AK: 'ALASKA', AZ: 'ARIZONA', AR: 'ARKANSAS', CA: 'CALIFORNIA', CO: 'COLORADO',
  CT: 'CONNECTICUT', DE: 'DELAWARE', FL: 'FLORIDA', GA: 'GEORGIA', HI: 'HAWAII', ID: 'IDAHO',
  IL: 'ILLINOIS', IN: 'INDIANA', IA: 'IOWA', KS: 'KANSAS', KY: 'KENTUCKY', LA: 'LOUISIANA',
  ME: 'MAINE', MD: 'MARYLAND', MA: 'MASSACHUSETTS', MI: 'MICHIGAN', MN: 'MINNESOTA', MS: 'MISSISSIPPI',
  MO: 'MISSOURI', MT: 'MONTANA', NE: 'NEBRASKA', NV: 'NEVADA', NH: 'NEW HAMPSHIRE', NJ: 'NEW JERSEY',
  NM: 'NEW MEXICO', NY: 'NEW YORK', NC: 'NORTH CAROLINA', ND: 'NORTH DAKOTA', OH: 'OHIO', OK: 'OKLAHOMA',
  OR: 'OREGON', PA: 'PENNSYLVANIA', RI: 'RHODE ISLAND', SC: 'SOUTH CAROLINA', SD: 'SOUTH DAKOTA',
  TN: 'TENNESSEE', TX: 'TEXAS', UT: 'UTAH', VT: 'VERMONT', VA: 'VIRGINIA', WA: 'WASHINGTON',
  WV: 'WEST VIRGINIA', WI: 'WISCONSIN', WY: 'WYOMING',
} as const;
const reportCode = /^[a-z\d-]{4,80}$/i;
const awardCode = /^AWARD-\d{4,}$/;
const findingCode = /^\d{4}-\d{3,}$/;

type BulkTable = 'general' | 'federal_awards' | 'findings';
type CsvRow = Record<string, string>;
type Auditee = {
  state_code: string; auditee_ein: string; audit_year: number; organization_label: string | null; report_id: string;
};
type Finding = {
  state_code: string; auditee_ein: string; audit_year: number; report_id: string; aln: string;
  finding_ref: string; repeat_flag: boolean | null; prior_finding_ref: string; requirement_code: string;
};
type Control = {
  year: number; statewideReports: number; statewideAwards: number; publishedFindingCount: number;
  parsedFindingCount: number; stagedFindingCount: number; states: string[];
  repeatedSourceKeys: number; conflictingPublishedLinkKeys: number; unidentifiedProgramFindings: number;
};

// Strict RFC-style scan, keeping one row in memory. Wholesale CSV decoding
// of the award extract would retain hundreds of thousands of unused rows.
function* readCsvFields(text: string): Generator<string[]> {
  let row: string[] = [];
  let field = '';
  let quote = false;
  let closedQuote = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let position = 0; position < source.length; position += 1) {
    const character = source[position];
    if (quote) {
      if (character === '"' && source[position + 1] === '"') {
        field += '"';
        position += 1;
      } else if (character === '"') {
        quote = false;
        closedQuote = true;
      } else field += character;
    } else if ((character === '\r' && source[position + 1] === '\n')) {
      continue;
    } else if (character === ',' || character === '\n') {
      row.push(field);
      field = '';
      closedQuote = false;
      if (character === '\n') {
        if (row.length > 1 || row[0] !== '') yield row;
        row = [];
      }
    } else if (character === '"' && field === '' && !closedQuote) {
      quote = true;
    } else {
      if (closedQuote || character === '"' || character === '\r') throw new Error('An audit CSV contained malformed quoting.');
      field += character;
    }
  }
  if (quote) throw new Error('An audit CSV ended within a quoted field.');
  if (field !== '' || row.length > 0 || closedQuote) yield [...row, field];
}

function* readCsvColumns(bytes: Buffer, requested: string[]): Generator<CsvRow> {
  const rows = readCsvFields(bytes.toString('utf8'));
  const header = rows.next();
  if (header.done || requested.some(column => header.value.filter(name => name === column).length !== 1)) {
    throw new Error('An audit CSV did not contain the required published columns.');
  }
  const indexes = requested.map(column => header.value.indexOf(column));
  for (const row of rows) {
    if (row.length !== header.value.length) throw new Error('An audit CSV row had a different field count than its header.');
    yield Object.fromEntries(requested.map((column, index) => [column, row[indexes[index]].trim()]));
  }
}

function statewideNameMatches(state: string, publisherName: string) {
  const name = STATES[state as keyof typeof STATES];
  if (!name) return false;
  const normalized = publisherName.toUpperCase().replace(/[^A-Z]+/g, ' ').trim();
  // Match entire government names. Agency, university and local-government
  // titles that merely contain a state name remain outside this statewide cut.
  return [name, `STATE OF ${name}`, `${name} STATE`, `${name} STATE GOVERNMENT`, `COMMONWEALTH OF ${name}`,
    `STATE OF ${name} STATEWIDE SINGLE AUDIT`, `${name} STATEWIDE SINGLE AUDIT`].includes(normalized);
}

function parseAuditees(year: number, general: Buffer, firstAuditYear: number, lastAuditYear: number) {
  const auditees = new Map<string, Auditee>();
  for (const row of readCsvColumns(general, ['report_id', 'auditee_ein', 'audit_year', 'auditee_name', 'auditee_state',
    'entity_type', 'audit_type', 'is_public'])) {
    if (row.entity_type.toLowerCase() !== 'state' ||
      !statewideNameMatches(row.auditee_state.toUpperCase(), row.auditee_name) ||
      row.audit_type.toLowerCase() !== 'single-audit' || !['true', 't', '1'].includes(row.is_public.toLowerCase())) continue;
    const ein = row.auditee_ein.replace(/-/g, '');
    const state = row.auditee_state.toUpperCase();
    const auditedYear = Number(row.audit_year);
    if (!Number.isInteger(auditedYear) || auditedYear < firstAuditYear || auditedYear > lastAuditYear) continue;
    if (!reportCode.test(row.report_id) || !/^\d{9}$/.test(ein) ||
      auditees.has(row.report_id)) {
      throw new Error(`The ${year} FAC statewide audit control contained an invalid or repeated report identifier.`);
    }
    auditees.set(row.report_id, {
      state_code: state, auditee_ein: ein, audit_year: auditedYear, report_id: row.report_id,
      organization_label: ResolveChainLabel(row.report_id, row.auditee_name).label,
    });
  }
  if (new Set([...auditees.values()].map(row => row.state_code)).size < facRules.minimumStateCount) {
    throw new Error(`Fewer than 11 statewide filings could be confirmed in the ${year} FAC general file.`);
  }
  return auditees;
}

function parseAwardControls(year: number, federalAwards: Buffer, auditees: Map<string, Auditee>) {
  const awards = new Map<string, { aln: string; count: number; observed: number }>();
  for (const row of readCsvColumns(federalAwards, ['report_id', 'award_reference', 'audit_year',
    'federal_agency_prefix', 'federal_award_extension', 'findings_count'])) {
    const auditee = auditees.get(row.report_id);
    if (!auditee) continue;
    const key = `${row.report_id}/${row.award_reference}`;
    if (Number(row.audit_year) !== auditee.audit_year || !awardCode.test(row.award_reference) ||
      !/^\d+$/.test(row.findings_count) || !Number.isSafeInteger(Number(row.findings_count)) || awards.has(key)) {
      throw new Error(`The ${year} FAC statewide award file had an invalid finding count or award identifier.`);
    }
    const aln = /^\d{2}$/.test(row.federal_agency_prefix) &&
      /^(?:\d{3}[A-Z]?|RD\d*|U\d{2})$/.test(row.federal_award_extension)
      ? `${row.federal_agency_prefix}.${row.federal_award_extension}` : '';
    awards.set(key, { aln, count: Number(row.findings_count), observed: 0 });
  }
  if (awards.size === 0) throw new Error(`The ${year} FAC award extract contained no matched statewide awards.`);
  return awards;
}

function parseFindings(year: number, findings: Buffer, auditees: Map<string, Auditee>,
  awards: ReturnType<typeof parseAwardControls>) {
  const staged = new Map<string, Finding>();
  const awardFindings = new Set<string>();
  let parsedCount = 0;
  let repeatedSourceKeys = 0;
  let unidentifiedProgramFindings = 0;
  const conflictingPublishedLinks = new Set<string>();
  for (const row of readCsvColumns(findings, ['report_id', 'award_reference', 'audit_year', 'reference_number',
    'is_repeat_finding', 'prior_finding_ref_numbers', 'type_requirement'])) {
    const auditee = auditees.get(row.report_id);
    if (!auditee) continue;
    const awardKey = `${row.report_id}/${row.award_reference}`;
    const award = awards.get(awardKey);
    const findingKey = `${awardKey}/${row.reference_number}`;
    if (!award || Number(row.audit_year) !== auditee.audit_year || !findingCode.test(row.reference_number)) {
      throw new Error(`The ${year} FAC finding extract had an invalid statewide report/award/finding key.`);
    }
    if (awardFindings.has(findingKey)) repeatedSourceKeys += 1;
    awardFindings.add(findingKey);
    award.observed += 1;
    parsedCount += 1;
    // Reconcile the publisher's full row count, including migrated award
    // records with a missing ALN. Only attributed rows have a DSO identity.
    if (!award.aln) {
      unidentifiedProgramFindings += 1;
      continue;
    }
    const priorRefs = row.prior_finding_ref_numbers.split(/[;,]/).map(value => value.trim())
      .filter(value => findingCode.test(value) && Number(value.slice(0, 4)) === auditee.audit_year - 1);
    const finding: Finding = {
      state_code: auditee.state_code, auditee_ein: auditee.auditee_ein, audit_year: auditee.audit_year, report_id: row.report_id,
      aln: award.aln, finding_ref: row.reference_number,
      repeat_flag: row.is_repeat_finding === 'Y' ? true : row.is_repeat_finding === 'N' ? false : null,
      prior_finding_ref: new Set(priorRefs).size === 1 ? priorRefs[0] : '',
      requirement_code: /^[ABCDEFGHIJKLMNP]+$/.test(row.type_requirement) ? row.type_requirement : '',
    };
    const key = `${row.report_id}/${finding.aln}/${finding.finding_ref}`;
    const previous = staged.get(key);
    if (previous) {
      if (previous.repeat_flag !== finding.repeat_flag || previous.prior_finding_ref !== finding.prior_finding_ref) {
        conflictingPublishedLinks.add(key);
      }
      // FAC can report several records for one finding. Count each record
      // against its award total, but withhold a conflicting repeat link at
      // the canonical program-finding grain.
      finding.repeat_flag = conflictingPublishedLinks.has(key) ? null : previous.repeat_flag;
      finding.prior_finding_ref = conflictingPublishedLinks.has(key) ? '' : previous.prior_finding_ref;
      finding.requirement_code = [...new Set(previous.requirement_code + finding.requirement_code)].sort().join('');
    }
    staged.set(key, finding);
  }
  if ([...awards.values()].some(award => Math.abs(award.observed - award.count) > facRules.countTolerance)) {
    throw new Error(`The ${year} FAC statewide findings did not reconcile to the published award finding counts.`);
  }
  const control: Control = {
    year, statewideReports: auditees.size, statewideAwards: awards.size,
    publishedFindingCount: [...awards.values()].reduce((sum, award) => sum + award.count, 0),
    parsedFindingCount: parsedCount, stagedFindingCount: staged.size,
    states: [...new Set([...auditees.values()].map(row => row.state_code))].sort(),
    repeatedSourceKeys, conflictingPublishedLinkKeys: conflictingPublishedLinks.size, unidentifiedProgramFindings,
  };
  return { findings: [...staged.values()], control };
}

export function parseFederalSingleAuditYear(year: number, general: Buffer, federalAwards: Buffer, findings: Buffer) {
  const auditees = parseAuditees(year, general, year - 1, year);
  const awards = parseAwardControls(year, federalAwards, auditees);
  return { auditees: [...auditees.values()], ...parseFindings(year, findings, auditees, awards) };
}

async function retrieveBulkTable(context: EfficiencyStageContext, year: number, table: BulkTable) {
  const uri = `${BY_AUDIT_YEAR}/${year}-ay-${table}.csv`;
  const { bytes } = await context.client.FetchBytes(uri, { headers: { Accept: 'text/csv' } });
  // Store only the stable public link. The temporary redirect is signed.
  await context.archive(uri, bytes);
  return bytes;
}

export async function stageFederalSingleAudits(context: EfficiencyStageContext, years: readonly number[]) {
  const auditees: Auditee[] = [];
  const findings: Finding[] = [];
  const controls: Control[] = [];
  // FAC's audit-year downloads can include late filings and filings covering
  // the preceding fiscal year. The audit_year field governs the analysis.
  const firstAuditYear = Math.min(...years) - 1;
  const lastAuditYear = Math.max(...years) - 1;
  for (const year of years) {
    // Keep each large source buffer within its parse step.
    const reportMap = parseAuditees(year, await retrieveBulkTable(context, year, 'general'), firstAuditYear, lastAuditYear);
    const awards = parseAwardControls(year, await retrieveBulkTable(context, year, 'federal_awards'), reportMap);
    const result = parseFindings(year, await retrieveBulkTable(context, year, 'findings'), reportMap, awards);
    auditees.push(...reportMap.values());
    findings.push(...result.findings);
    controls.push(result.control);
  }
  // FAC notes that seemingly independent valid submissions can supersede one
  // another. Reconcile both source filings first. Until they can be linked
  // authoritatively, exclude their state/year from longitudinal comparison.
  // https://www.fac.gov/data/reliability/concerns/2026-07-01-duplicate-submissions/
  const stateAuditYears = new Map<string, Set<string>>();
  for (const row of auditees) {
    const key = `${row.state_code}/${row.audit_year}`;
    const reports = stateAuditYears.get(key) ?? new Set<string>();
    reports.add(row.report_id);
    stateAuditYears.set(key, reports);
  }
  const ambiguousStateAuditYears = [...stateAuditYears].filter(([, reports]) => reports.size > 1)
    .map(([year]) => year).sort();
  const ambiguousReportIds = new Set(ambiguousStateAuditYears.flatMap(year => [...stateAuditYears.get(year)!]));
  if (new Set(auditees.map(row => row.report_id)).size !== auditees.length) {
    throw new Error('FAC bulk slices repeat a report across distinct download files.');
  }
  return {
    auditees: auditees.filter(row => !ambiguousReportIds.has(row.report_id)),
    findings: findings.filter(row => !ambiguousReportIds.has(row.report_id)),
    ruleParameters: { ...facRules, publishedDownloadYears: [...years] },
    controls, ambiguousStateAuditYears, asOfDate: new Date().toISOString().slice(0, 10),
  };
}

export const FAC_BULK_UNBLOCK = gapUnblock;
