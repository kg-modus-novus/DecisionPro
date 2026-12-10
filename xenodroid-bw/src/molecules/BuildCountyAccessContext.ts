// CodeXen-Container: v1 kind=object container=BuildCountyAccessContext owns=published-aggregate-county-count
import fs from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import AdmZip from 'adm-zip';
import { config, REPO_ROOT } from '../config.js';
import { CompleteLoadHistory, InsertLoadHistory, newId } from '../atoms/LoadHistoryAtoms.js';
import { psaStore } from '../psa/filesystemPsa.js';
import { ParseCsvRecords, Sha256 } from '../adapters/operationalPublicSources.js';
import { HCRIS_REQUEST, HCRIS_ROLLUP_SOURCE, HCRIS_SELECTION_POLICY } from '../adapters/hcrisPublishedReports.js';

/**
 * Business Action: BuildCountyAccessContext
 *
 * Joins, per state and county, the public denominators the county access
 * review needs beside the HCRIS negative-margin rollup:
 *  - Medicaid members (KY DMS "Monthly Membership Counts by County" PDF, all
 *    counties; the retained hydration pack bound six) or eligibles (FL AHCA
 *    "Age by County" eligibility PDF, 67 counties);
 *  - HRSA AHRF primary-care HPSA designation (county file, both states);
 *  - CMS Care Compare certified nursing-facility beds and 1–2 star counts;
 *  - the HCRIS county rollup already in the warehouse.
 * Every source is a publisher file already retained locally; the Kentucky
 * PDF is landed into PSA with its hash on first use. Nothing is imputed: a
 * county absent from a source carries null for that source.
 */

type Row = {
  state: string; countyKey: string; countyName: string; fips: string | null;
  members: number | null; membersPeriod: string | null; membersSource: string | null;
  hpsaCode: string | null; hpsaLabel: string | null; hpsaVintage: string | null;
  snfBeds: number | null; snfFacilities: number | null; lowRatedSnf: number | null;
  hcrisFacilities: number | null; hcrisNegative: number | null; hcrisBeds: number | null; hcrisMedicaidShare: number | null;
  sources: string[];
};

type State = 'KY' | 'FL';
type Check = { check_id: string; ok: boolean; expected: string; actual: string; detail: string };
type Attestation = { checks: Check[]; sourceNotes: string[] };
type CountyRollup = {
  state_code: State; county_name: string; facilities: string; beds: string | null; review_count: string;
};
type HcrisCountyRollup = CountyRollup & {
  report_count: string | null; valid_day_report_count: string | null;
  medicaid_days: string | null; total_days: string | null;
};

const COUNTY_REQUEST = 'DR-REAL-COUNTY-ACCESS-CONTEXT';
const COUNTY_COUNTS = { KY: 120, FL: 67 } as const;
const FIPS_PREFIX = { KY: '21', FL: '12' } as const;
const COUNTY_CHECK_IDS = [
  'COUNTY-KY-PDF-COUNTIES', 'COUNTY-KY-PDF-SUM', 'COUNTY-FL-PDF-COUNTIES',
  'COUNTY-FL-PDF-SUM', 'COUNTY-AHRF-ROWS', 'COUNTY-SNF-COUNTY-TOTALS', 'COUNTY-HCRIS-COUNTY-TOTALS',
];

const HPSA_LABELS: Record<string, string> = { '0': 'No primary-care HPSA designation', '1': 'Whole-county primary-care HPSA', '2': 'Part-county primary-care HPSA' };

// Publisher spelling variants reconciled to one key: AHCA prints Miami-Dade
// as DADE, and one HCRIS row spells Hillsborough as HILLSBOURGH. City names
// that appear in the HCRIS county field (e.g. JACKSONVILLE, OCALA) are left
// unmatched rather than guessed.
const COUNTY_ALIASES: Record<string, string> = { DADE: 'MIAMIDADE', HILLSBOURGH: 'HILLSBOROUGH' };
export function countyKey(name: string, state: State) {
  const key = name.toUpperCase().replace(/\bCOUNTY\s*$/, '').replace(/[^A-Z]/g, '');
  return state === 'FL' ? COUNTY_ALIASES[key] || key : key;
}

function JoinCountyKey(state: State, name: string) {
  return `${state}|${countyKey(name, state)}`;
}

function SumReportedValues(values: Array<string | null>) {
  const reported = values.filter((value): value is string => value !== null);
  return reported.length === 0 ? null : reported.reduce((sum, value) => sum + Number(value), 0);
}

const toNumber = (text: string) => Number(String(text).replace(/,/g, ''));

async function pdfLines(bytes: Buffer): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true, verbosity: 0 });
  const doc = await task.promise;
  const lines: string[] = [];
  for (let index = 1; index <= doc.numPages; index += 1) {
    const page = await doc.getPage(index);
    const content = await page.getTextContent();
    let current = '';
    for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
      if (item.str) current += item.str;
      if (item.hasEOL) { lines.push(current.replace(/\s+/g, ' ').trim()); current = ''; } else if (item.str && !item.str.endsWith(' ')) current += ' ';
    }
    if (current.trim()) lines.push(current.replace(/\s+/g, ' ').trim());
    page.cleanup();
  }
  await task.destroy();
  return lines;
}

async function latestMatching(dir: string, pattern: RegExp) {
  let files: string[] = [];
  try { files = (await fs.readdir(dir)).filter((f) => pattern.test(f)).sort(); } catch { return null; }
  return files.length ? path.join(dir, files[files.length - 1]) : null;
}

async function latestUnderStamps(root: string, pattern: RegExp) {
  let stamps: string[] = [];
  try { stamps = (await fs.readdir(root)).sort().reverse(); } catch { return null; }
  for (const stamp of stamps) {
    const hit = await latestMatching(path.join(root, stamp), pattern);
    if (hit) return hit;
  }
  return null;
}

/** "001 - Adair 1,465 1,156 1,305 1,066 1,051 2,444 8,487" → county + total members. */
export function ParseKentuckyCountyMembership(lines: string[]) {
  const counties: Array<{ county: string; members: number }> = [];
  let period: string | null = null;
  let statewide: number | null = null;
  for (const line of lines) {
    const coverage = line.match(/^(\d{1,2})\/1\/(\d{4}) \d{1,2}\/\d{1,2}\/\d{4}\s*$/);
    if (coverage) period = `${coverage[2]}-${coverage[1].padStart(2, '0')}`;
    const county = line.match(/^(\d{3}) - (.+?) ((?:[\d,]+ ){6})([\d,]+)\s*$/);
    if (county && county[1] !== '000') counties.push({ county: county[2].trim(), members: toNumber(county[4]) });
    const total = line.match(/^Unduplicated Member Count.*$/);
    if (total) { /* value is on the next line; handled below */ }
    const totalValue = line.match(/^([\d,]{7,}) ([\d,]+)\s*$/);
    if (totalValue && statewide == null) statewide = toNumber(totalValue[1]);
  }
  return { counties, period, statewide };
}

/** "BAY 6,799 5,172 7,457 1,048 4,699 4,649 1,059 2,434 968 313 34,598" → county + total eligibles. */
export function ParseFloridaCountyEligibles(lines: string[]) {
  const counties: Array<{ county: string; eligible: number }> = [];
  let statewide: number | null = null;
  for (const line of lines) {
    const county = line.match(/^([A-Z][A-Z .'-]*?)\s+((?:[\d,]+\s+){10})([\d,]+)\s*$/);
    if (!county) continue;
    const name = county[1].trim();
    if (/^STATE TOTAL/i.test(name)) { statewide = toNumber(county[3]); continue; }
    // "OTHER STATES" and "UNKNOWN" are residual rows in the state total, not counties.
    if (/LAST (MONTH|YEAR)|CHANGE|TOTAL|OTHER STATES|UNKNOWN/i.test(name)) continue;
    // AHCA prints Miami-Dade as "DADE"; Care Compare and HCRIS use "Miami-Dade".
    counties.push({ county: name === 'DADE' ? 'MIAMI-DADE' : name, eligible: toNumber(county[3]) });
  }
  return { counties, statewide };
}

export class BuildCountyAccessContext {
  Status: 'INITIAL' | 'SUCCEEDED' | 'FAILED' = 'INITIAL';
  ErrorMessage = '';
  Rows: Row[] = [];
  Checks: Check[] = [];
  Notes: string[] = [];

  private LoadHistoryId = '';
  private CountyWriteResult: { rowCount: number | null } = { rowCount: 0 };
  private Counties = new Map<string, Row>();
  private SnfRollups: CountyRollup[] = [];
  private HcrisRollups: HcrisCountyRollup[] = [];
  private SnfCounties = new Map<string, CountyRollup[]>();
  private HcrisCounties = new Map<string, HcrisCountyRollup[]>();

  constructor(private readonly client: pg.PoolClient) {}

  async Run() {
    if (this.Status !== 'INITIAL') return;
    this.InitializeCountyAccessLoad();
    await this.OpenCountyAccessLoad();
    try {
      await this.ReadCanonicalAhrfCounties();
      await this.LoadKentuckyMembership();
      await this.LoadFloridaEligibility();
      await this.ReadSnfRollups();
      await this.ReadHcrisRollups();
      this.GroupFacilityRollupsByCanonicalCounty();
      this.AttachCountyFacilityRollups();
      this.CheckCountyRollupTotals();
      this.StageCountyAccessRows();
      this.RequireCountySourceReconciliation();
      await this.WriteCountyAccessRows();
      await this.CompleteCountyAccessLoad();
      this.Status = 'SUCCEEDED';
    } catch (error) {
      this.Status = 'FAILED';
      this.ErrorMessage = error instanceof Error ? error.message : String(error);
      await this.FailCountyAccessLoad();
    }
  }

  private InitializeCountyAccessLoad() {
    this.LoadHistoryId = newId('LH-COUNTY-CTX');
  }

  private async OpenCountyAccessLoad() {
    await InsertLoadHistory(this.client, {
      load_history_id: this.LoadHistoryId, data_request_id: COUNTY_REQUEST, started_at: new Date(),
      source_uri: 'county access context (KY DMS county PDF · FL AHCA eligibility PDF · HRSA AHRF · CMS Care Compare · CMS HCRIS)',
      load_class: 'REAL',
    });
  }

  private async ReadCanonicalAhrfCounties() {
    const ahrfZip = await latestMatching(path.join(config.psaRoot, '..', 'tmp-ahrf'), /^AHRF_\d{4}-\d{4}_CSV\.zip$/i);
    if (!ahrfZip) {
      this.Checks.push({ check_id: 'COUNTY-AHRF-ROWS', ok: false, expected: 'a retained AHRF county CSV zip',
        actual: 'none', detail: 'No AHRF county file available locally.' });
      return;
    }
    const entry = new AdmZip(ahrfZip).getEntries().find(file => /AHRF\d{4}\.csv$/i.test(file.entryName));
    if (!entry) throw new Error(`No AHRF county CSV inside ${path.basename(ahrfZip)}`);
    const records = ParseCsvRecords(entry.getData().toString('latin1'));
    const vintage = path.basename(ahrfZip).match(/(\d{4}-\d{4})/)?.[1] ?? null;
    const hpsaField = Object.keys(records[0] ?? {}).filter(key => /^hpsa_prim_care_\d{2}$/.test(key)).sort().pop();
    if (!hpsaField) throw new Error('AHRF county CSV has no hpsa_prim_care_* column');

    const fipsCodes = new Set<string>();
    const matched = { KY: 0, FL: 0 };
    for (const record of records) {
      const state = String(record.st_name_abbrev ?? '').toUpperCase();
      if (state !== 'KY' && state !== 'FL') continue;
      const countyName = String(record.cnty_name ?? '').trim().replace(/\s+COUNTY$/i, '').toUpperCase();
      const fips = String(record.fips_st_cnty ?? '').trim();
      const key = JoinCountyKey(state, countyName);
      if (!countyName || !/^\d{5}$/.test(fips) || !fips.startsWith(FIPS_PREFIX[state]) ||
        this.Counties.has(key) || fipsCodes.has(fips)) {
        throw new Error(`AHRF county and FIPS identity failed for ${state} ${countyName}.`);
      }
      fipsCodes.add(fips);
      matched[state] += 1;
      const hpsaCode = String(record[hpsaField] ?? '').trim() || null;
      this.Counties.set(key, {
        state, countyKey: countyKey(countyName, state), countyName, fips,
        members: null, membersPeriod: null, membersSource: null,
        hpsaCode, hpsaLabel: hpsaCode === null ? null : (HPSA_LABELS[hpsaCode] ?? `AHRF code ${hpsaCode}`), hpsaVintage: vintage,
        snfBeds: null, snfFacilities: null, lowRatedSnf: null,
        hcrisFacilities: null, hcrisNegative: null, hcrisBeds: null, hcrisMedicaidShare: null,
        sources: ['HRSA_AHRF'],
      });
    }
    this.Checks.push({ check_id: 'COUNTY-AHRF-ROWS',
      ok: matched.KY === COUNTY_COUNTS.KY && matched.FL === COUNTY_COUNTS.FL,
      expected: '120 KY and 67 FL counties with unique FIPS', actual: `${matched.KY} KY and ${matched.FL} FL counties`,
      detail: `${path.basename(ahrfZip)} field ${hpsaField}` });
    this.Notes.push(`HRSA AHRF ${vintage} primary-care HPSA code (${hpsaField}) for ${fipsCodes.size} KY+FL counties.`);
  }

  private KentuckyPdfPath = '';
  private KentuckyPdfBytes = Buffer.alloc(0);
  private KentuckyPsaObject = { objectKey: '', contentHash: '', byteLength: 0 };
  private KentuckyMembershipLines: string[] = [];
  private MembershipCountyKeys: string[] = [];
  private MembershipState: State = 'KY';
  private MembershipCountyKeysReconcile = false;

  private AreMembershipCountyKeysReconciled() {
    this.MembershipCountyKeysReconcile = this.MembershipCountyKeys.length === COUNTY_COUNTS[this.MembershipState] &&
      new Set(this.MembershipCountyKeys).size === COUNTY_COUNTS[this.MembershipState] &&
      this.MembershipCountyKeys.every(key => this.Counties.has(key));
  }

  private async LoadKentuckyMembership() {
    await this.LocateKentuckyMembershipPdf();
    if (!this.KentuckyPdfPath) {
      this.RecordMissingKentuckyMembership();
      return;
    }
    await this.ReadKentuckyMembershipPdf();
    await this.RetainKentuckyMembershipPdf();
    await this.IndexKentuckyMembershipPdf();
    await this.ParseKentuckyMembershipPdfLines();
    this.ReconcileKentuckyMembership();
  }

  private async LocateKentuckyMembershipPdf() {
    this.KentuckyPdfPath = (await latestMatching(path.join(config.psaRoot, '..', 'tmp-county-pdfs'), /^KYDWMMCC\d{8}\.pdf$/i)) ?? '';
  }

  private RecordMissingKentuckyMembership() {
    this.Checks.push({ check_id: 'COUNTY-KY-PDF-COUNTIES', ok: false, expected: 'a retained KYDWMMCC*.pdf',
      actual: 'none', detail: 'No Kentucky county membership PDF available locally.' });
  }

  private async ReadKentuckyMembershipPdf() {
    if (!this.KentuckyPdfPath) return;
    this.KentuckyPdfBytes = await fs.readFile(this.KentuckyPdfPath);
  }

  private async RetainKentuckyMembershipPdf() {
    if (!this.KentuckyPdfBytes.length) return;
    this.KentuckyPsaObject = await psaStore.PutObject(
      `psa/KY_DMS_COUNTY_COUNTS/REAL/${this.LoadHistoryId}/${path.basename(this.KentuckyPdfPath)}`, this.KentuckyPdfBytes);
  }

  private async IndexKentuckyMembershipPdf() {
    if (!this.KentuckyPsaObject.objectKey) return;
    await this.client.query(
      `INSERT INTO bw_psa_meta.object_index (object_key,from_sys_id,load_history_id,load_class,content_hash,byte_length)
       VALUES ($1,'KY_DMS_COUNTY_COUNTS',$2,'REAL',$3,$4)`,
      [this.KentuckyPsaObject.objectKey, this.LoadHistoryId, this.KentuckyPsaObject.contentHash, this.KentuckyPsaObject.byteLength],
    );
  }

  private async ParseKentuckyMembershipPdfLines() {
    if (!this.KentuckyPdfBytes.length) return;
    this.KentuckyMembershipLines = await pdfLines(this.KentuckyPdfBytes);
  }

  private ReconcileKentuckyMembership() {
    const parsed = ParseKentuckyCountyMembership(this.KentuckyMembershipLines);
    this.MembershipState = 'KY';
    this.MembershipCountyKeys = parsed.counties.map(county => JoinCountyKey('KY', county.county));
    this.AreMembershipCountyKeysReconciled();
    const sum = parsed.counties.reduce((total, county) => total + county.members, 0);
    this.Checks.push({ check_id: 'COUNTY-KY-PDF-COUNTIES', ok: this.MembershipCountyKeysReconcile,
      expected: '120 unique AHRF Kentucky counties', actual: String(parsed.counties.length),
      detail: `${path.basename(this.KentuckyPdfPath)} coverage month ${parsed.period}` });
    this.Checks.push({ check_id: 'COUNTY-KY-PDF-SUM',
      ok: parsed.statewide !== null && Math.abs(sum - parsed.statewide) <= parsed.statewide * 0.001,
      expected: String(parsed.statewide ?? 'no statewide total on page'), actual: String(sum),
      detail: 'Sum of county totals compared with the PDF statewide unduplicated count, which includes a No County residual.' });
    if (!this.MembershipCountyKeysReconcile) return;
    for (const count of parsed.counties) {
      const county = this.Counties.get(JoinCountyKey('KY', count.county))!;
      county.members = count.members;
      county.membersPeriod = parsed.period;
      county.membersSource = 'KY_DMS_COUNTY_COUNTS';
      county.sources.push('KY_DMS_COUNTY_COUNTS');
    }
    this.Notes.push(`Kentucky members from ${path.basename(this.KentuckyPdfPath)} (coverage month ${parsed.period}),
      ${parsed.counties.length} counties, sha256 ${this.KentuckyPsaObject.contentHash.slice(0, 12)}…`.replace(/\s+/g, ' '));
  }

  private async LoadFloridaEligibility() {
      // Florida eligibles: latest AHCA age-by-county PDF already in the FL PSA.
      const flPdf = await latestUnderStamps(path.join(config.floridaPsaRoot, 'FL_ELIGIBILITY_REPORTS', 'REAL'), /^age-by-county-\d{6}\.pdf$/i);
      if (flPdf) {
        const bytes = await fs.readFile(flPdf);
        const parsed = ParseFloridaCountyEligibles(await pdfLines(bytes));
        const period = path.basename(flPdf).match(/(\d{4})(\d{2})/);
        const periodLabel = period ? `${period[1]}-${period[2]}` : null;
        const sum = parsed.counties.reduce((s, c) => s + c.eligible, 0);
        this.MembershipState = 'FL';
        this.MembershipCountyKeys = parsed.counties.map(county => JoinCountyKey('FL', county.county));
        this.AreMembershipCountyKeysReconciled();
        this.Checks.push({ check_id: 'COUNTY-FL-PDF-COUNTIES', ok: this.MembershipCountyKeysReconcile, expected: '67 unique AHRF Florida counties', actual: String(parsed.counties.length), detail: `${path.basename(flPdf)}` });
        this.Checks.push({ check_id: 'COUNTY-FL-PDF-SUM', ok: parsed.statewide !== null && Math.abs(sum - parsed.statewide) <= parsed.statewide * 0.01, expected: parsed.statewide == null ? 'no statewide total on page' : String(parsed.statewide), actual: String(sum), detail: 'Sum of the 67 county rows vs the PDF STATE TOTAL row (the total also includes the OTHER STATES and UNKNOWN residual rows, so a small residual is expected).' });
        for (const c of parsed.counties) { const r = this.Counties.get(JoinCountyKey('FL', c.county)); if (!r) continue; r.members = c.eligible; r.membersPeriod = periodLabel; r.membersSource = 'FL_ELIGIBILITY_REPORTS'; r.sources.push('FL_ELIGIBILITY_REPORTS'); }
        this.Notes.push(`Florida eligibles from ${path.basename(flPdf)} (sha256 ${Sha256(bytes).slice(0, 12)}…), ${parsed.counties.length} counties.`);
      } else {
        this.Checks.push({ check_id: 'COUNTY-FL-PDF-COUNTIES', ok: false, expected: 'a retained age-by-county PDF', actual: 'none', detail: 'No Florida eligibility PDF in the FL PSA.' });
      }

  }

  private async ReadSnfRollups() {
    this.SnfRollups = (await this.client.query<CountyRollup>(
      `SELECT state_code, county_name, COUNT(*)::text AS facilities, SUM(certified_beds)::text AS beds,
              COUNT(*) FILTER (WHERE overall_rating BETWEEN 1 AND 2)::text AS review_count
        FROM (SELECT DISTINCT ON (facility.ccn) facility.ccn, facility.state_code, facility.county_name,
                       facility.certified_beds, facility.overall_rating
                FROM bw_dso.dso_provider_facility facility
                JOIN bw_ctl.load_history attempt USING (load_history_id)
                WHERE facility.load_class = 'REAL' AND attempt.load_class = 'REAL' AND attempt.status = 'SUCCEEDED'
                  AND facility.state_code = ANY($1::text[])
                ORDER BY facility.ccn, facility.processing_date DESC NULLS LAST, attempt.completed_at DESC NULLS LAST,
                  facility.load_history_id DESC) f
        GROUP BY state_code, county_name`,
      [config.ofrStates],
    )).rows;
  }

  private async ReadHcrisRollups() {
    this.HcrisRollups = (await this.client.query<HcrisCountyRollup>(
      `WITH rollup_load AS (
         SELECT load_history_id, completed_at FROM bw_ctl.load_history
         WHERE data_request_id = $1 AND source_uri = $2 AND load_class = 'REAL' AND status = 'SUCCEEDED'
           AND notes LIKE $4
         ORDER BY completed_at DESC NULLS LAST, load_history_id DESC LIMIT 1
       ), report_days AS (
         SELECT state_code, county, COUNT(*)::text AS report_count,
                COUNT(*) FILTER (WHERE total_days_all > 0 AND total_days_medicaid BETWEEN 0 AND total_days_all)::text
                  AS valid_day_report_count,
                SUM(total_days_medicaid)::text AS medicaid_days, SUM(total_days_all)::text AS total_days
         FROM bw_dso.dso_facility_cost_report
         JOIN rollup_load USING (load_history_id)
         WHERE load_class = 'REAL'
         GROUP BY state_code, county
       )
       SELECT state_code, county AS county_name, facility_count::text AS facilities, total_beds::text AS beds,
              low_margin_facility_count::text AS review_count, report_count, valid_day_report_count, medicaid_days, total_days
       FROM bw_dso.dso_county_facility_rollup
       JOIN rollup_load USING (load_history_id)
       LEFT JOIN report_days USING (state_code, county)
       WHERE load_class = 'REAL' AND state_code = ANY($3::text[])`,
      [HCRIS_REQUEST, HCRIS_ROLLUP_SOURCE, config.ofrStates, `%${HCRIS_SELECTION_POLICY}%`],
    )).rows;
  }

  private GroupFacilityRollupsByCanonicalCounty() {
    this.SnfCounties = this.GroupMatchedCountyRollups(this.SnfRollups);
    this.HcrisCounties = this.GroupMatchedCountyRollups(this.HcrisRollups);
  }

  private GroupMatchedCountyRollups<Rollup extends CountyRollup>(rollups: Rollup[]) {
    const counties = new Map<string, Rollup[]>();
    for (const rollup of rollups) {
      const key = JoinCountyKey(rollup.state_code, rollup.county_name ?? '');
      if (!this.Counties.has(key)) continue;
      const group = counties.get(key) ?? [];
      group.push(rollup);
      counties.set(key, group);
    }
    return counties;
  }

  private AttachCountyFacilityRollups() {
    for (const [key, rollups] of this.SnfCounties) {
      const county = this.Counties.get(key)!;
      county.snfFacilities = SumReportedValues(rollups.map(row => row.facilities));
      county.snfBeds = SumReportedValues(rollups.map(row => row.beds));
      county.lowRatedSnf = SumReportedValues(rollups.map(row => row.review_count));
      county.sources.push('CMS_PROVIDER_DATA');
    }
    for (const [key, rollups] of this.HcrisCounties) {
      const county = this.Counties.get(key)!;
      county.hcrisFacilities = SumReportedValues(rollups.map(row => row.facilities));
      county.hcrisNegative = SumReportedValues(rollups.map(row => row.review_count));
      county.hcrisBeds = SumReportedValues(rollups.map(row => row.beds));
      this.HcrisCountyReportGroups = rollups;
      this.MeasureCountyMedicaidDayShare();
      county.hcrisMedicaidShare = this.CountyMedicaidDayShare;
      county.sources.push('CMS_HCRIS');
    }
  }

  private HcrisCountyReportGroups: HcrisCountyRollup[] = [];
  private CountyMedicaidDayShare: number | null = null;

  private MeasureCountyMedicaidDayShare() {
    this.CountyMedicaidDayShare = null;
    if (this.HcrisCountyReportGroups.length === 0 || this.HcrisCountyReportGroups.some(row =>
      row.report_count !== row.facilities || row.valid_day_report_count !== row.facilities ||
      row.medicaid_days === null || row.total_days === null)) return;
    this.CountyMedicaidDayShare = RatioOfReportedDays(
      SumReportedValues(this.HcrisCountyReportGroups.map(row => row.medicaid_days)),
      SumReportedValues(this.HcrisCountyReportGroups.map(row => row.total_days)),
    );
  }

  private CheckCountyRollupTotals() {
    this.CheckFacilityTotals('COUNTY-SNF-COUNTY-TOTALS', this.SnfRollups,
      county => [county.snfFacilities, county.snfBeds, county.lowRatedSnf]);
    this.CheckFacilityTotals('COUNTY-HCRIS-COUNTY-TOTALS', this.HcrisRollups,
      county => [county.hcrisFacilities, county.hcrisBeds, county.hcrisNegative]);
  }

  private CheckFacilityTotals(checkId: string, rollups: CountyRollup[], values: (county: Row) => (number | null)[]) {
    const totalsFromSource = [];
    const totalsFromCounties = [];
    const excluded = [];
    for (const state of config.ofrStates) {
      const source = rollups.filter(row => row.state_code === state);
      const matched = source.filter(row => this.Counties.has(JoinCountyKey(state, row.county_name ?? '')));
      const expected = ['facilities', 'beds', 'review_count'].map((column) =>
        SumReportedValues(matched.map(row => row[column as 'facilities' | 'beds' | 'review_count'])));
      const actual = [...this.Counties.values()].filter(row => row.state === state).map(values);
      const sums = [0, 1, 2].map(index =>
        SumReportedValues(actual.map(values => values[index] === null ? null : String(values[index]))));
      totalsFromSource.push(`${state}: ${expected.join('/')}`);
      totalsFromCounties.push(`${state}: ${sums.join('/')}`);
      excluded.push(`${state}: ${source.length - matched.length}`);
    }
    const expected = totalsFromSource.join(' · ');
    const actual = totalsFromCounties.join(' · ');
    this.Checks.push({ check_id: checkId,
      ok: config.ofrStates.every(state => rollups.some(row => row.state_code === state &&
        this.Counties.has(JoinCountyKey(state, row.county_name ?? '')))) && expected === actual,
      expected, actual,
      detail: `Facilities / beds / review count. Unmatched publisher groups excluded (${excluded.join(', ')}).` });
  }

  private StageCountyAccessRows() {
    this.Rows = [...this.Counties.values()].sort((a, b) => a.state.localeCompare(b.state) || a.countyName.localeCompare(b.countyName));
    this.Notes.push('HCRIS Medicaid day shares divide Medicaid days by all patient days where each facility report in the county rollup has both figures. Other shares are withheld.');
  }

  private RequireCountySourceReconciliation() {
    const failures = this.Checks.filter(check => !check.ok);
    if (failures.length > 0) {
      throw new Error(`County access source checks failed: ${failures.map(check =>
        `${check.check_id} expected ${check.expected} actual ${check.actual}`).join(', ')}`);
    }
  }

  private async WriteCountyAccessRows() {
    if (this.LoadHistoryId === '' || this.Rows.length !== COUNTY_COUNTS.KY + COUNTY_COUNTS.FL) {
      throw new Error('The county snapshot is not ready for storage.');
    }
    // Commit one staged snapshot. Readers use the version only after its
    // load history succeeds and its county-level checks are attached.
    this.CountyWriteResult = await this.client.query(
      `INSERT INTO bw_dso.dso_county_access_context
       (state_code, county_key, county_name, county_fips, medicaid_members, medicaid_members_period, medicaid_members_source,
        hpsa_primary_care_code, hpsa_primary_care_label, hpsa_vintage, certified_snf_beds, snf_facility_count, low_rated_snf_count,
        hcris_facility_count, hcris_negative_margin_count, hcris_total_beds, hcris_avg_medicaid_day_share,
        from_sys_ids, load_class, load_history_id)
       SELECT state, "countyKey", "countyName", fips, members, "membersPeriod", "membersSource",
              "hpsaCode", "hpsaLabel", "hpsaVintage", "snfBeds", "snfFacilities", "lowRatedSnf",
              "hcrisFacilities", "hcrisNegative", "hcrisBeds", "hcrisMedicaidShare", sources, 'REAL', $2
       FROM jsonb_to_recordset($1::jsonb) AS county (
         state text, "countyKey" text, "countyName" text, fips text, members numeric, "membersPeriod" text, "membersSource" text,
         "hpsaCode" text, "hpsaLabel" text, "hpsaVintage" text, "snfBeds" numeric, "snfFacilities" numeric, "lowRatedSnf" numeric,
         "hcrisFacilities" numeric, "hcrisNegative" numeric, "hcrisBeds" numeric, "hcrisMedicaidShare" numeric, sources text[]
       )`,
      [JSON.stringify(this.Rows), this.LoadHistoryId],
    );
    if (this.CountyWriteResult.rowCount !== this.Rows.length) {
      throw new Error('Stored county row count did not reconcile to the staged snapshot.');
    }
  }

  private async CompleteCountyAccessLoad() {
    await CompleteLoadHistory(this.client, this.LoadHistoryId, {
      status: 'SUCCEEDED', row_count: this.Rows.length, as_of_date: new Date().toISOString().slice(0, 10),
      notes: JSON.stringify({ checks: this.Checks, sourceNotes: this.Notes } satisfies Attestation),
    });
  }

  private async FailCountyAccessLoad() {
    await CompleteLoadHistory(this.client, this.LoadHistoryId, { status: 'FAILED', notes: this.ErrorMessage });
  }
}


export function RatioOfReportedDays(medicaidDays: number | null, allDays: number | null) {
  return allDays !== null && allDays > 0 && medicaidDays !== null ? medicaidDays / allDays : null;
}

function generatedModule(payload: unknown) {
  return `/**
 * Generated by XenoDroid BW export — do not hand-edit.
 * County access context, state-neutral (KY + FL): Medicaid members or
 * eligibles, HRSA primary-care HPSA designation, CMS certified nursing beds,
 * and the HCRIS negative-margin rollup, joined by county. A denominator for
 * access review — never a closure prediction or an access finding.
 */
export const COUNTY_ACCESS_CONTEXT = ${JSON.stringify(payload, null, 2)};
`;
}

export class ExportCountyAccessContextForUi {
  Status: 'INITIAL' | 'SUCCEEDED' | 'FAILED' = 'INITIAL';
  ErrorMessage = '';
  ExportPath = path.join(REPO_ROOT, 'wireframe V1', 'app', 'src', 'data', 'alp', 'countyAccessContext.js');
  CountyCount = 0;

  constructor(private readonly client: pg.PoolClient) {}

  async Run() {
    if (this.Status !== 'INITIAL') return;
    try {
      const rows = await this.client.query<Record<string, string | null>>(
        `WITH latest AS (
           SELECT load_history_id, notes FROM bw_ctl.load_history
           WHERE data_request_id = $1 AND load_class = 'REAL' AND status = 'SUCCEEDED'
           ORDER BY completed_at DESC NULLS LAST, load_history_id DESC LIMIT 1
         )
         SELECT county.*, latest.notes AS source_attestation
         FROM bw_dso.dso_county_access_context county JOIN latest USING (load_history_id)
         WHERE county.load_class = 'REAL'
         ORDER BY county.state_code, county.county_key`,
        [COUNTY_REQUEST],
      );
      const attestation = ParseCountyAttestation(rows.rows[0]?.source_attestation ?? '');
      if (rows.rows.length !== COUNTY_COUNTS.KY + COUNTY_COUNTS.FL ||
        !config.ofrStates.every(state => rows.rows.filter(row => row.state_code === state).length === COUNTY_COUNTS[state]) ||
        new Set(rows.rows.map(row => row.county_fips)).size !== rows.rows.length ||
        rows.rows.some(row => !row.county_fips || !/^\d{5}$/.test(row.county_fips))) {
        throw new Error('County access export requires the complete 120 KY and 67 FL county version with unique FIPS.');
      }
      const num = (v: string | null) => (v == null ? null : Number(v));
      const byState: Record<string, unknown> = {};
      for (const state of config.ofrStates) {
        const counties = rows.rows.filter((r) => r.state_code === state).map((r) => {
          const members = num(r.medicaid_members); const snfBeds = num(r.certified_snf_beds);
          return {
            county: r.county_name, countyKey: r.county_key, fips: r.county_fips,
            medicaidMembers: members, membersPeriod: r.medicaid_members_period, membersSource: r.medicaid_members_source,
            hpsaPrimaryCareCode: r.hpsa_primary_care_code, hpsaPrimaryCareLabel: r.hpsa_primary_care_label, hpsaVintage: r.hpsa_vintage,
            certifiedSnfBeds: snfBeds, snfFacilityCount: num(r.snf_facility_count), lowRatedSnfCount: num(r.low_rated_snf_count),
            hcrisFacilityCount: num(r.hcris_facility_count), hcrisNegativeMarginCount: num(r.hcris_negative_margin_count),
            hcrisTotalBeds: num(r.hcris_total_beds), hcrisAvgMedicaidDayShare: num(r.hcris_avg_medicaid_day_share),
            snfBedsPer1kMembers: members && snfBeds != null ? Number(((snfBeds / members) * 1000).toFixed(2)) : null,
            sources: r.from_sys_ids as unknown as string[],
          };
        });
        byState[state] = {
          state,
          membersLabel: state === 'FL' ? 'Medicaid eligibles (AHCA point-in-time count)' : 'Medicaid members (DMS monthly count)',
          countyCount: counties.length,
          countiesWithMembers: counties.filter((c) => c.medicaidMembers != null).length,
          countiesWithHpsa: counties.filter((c) => c.hpsaPrimaryCareCode != null).length,
          counties,
        };
        this.CountyCount += counties.length;
      }
      const payload = {
        schema: 'decisionpro/county-access-context/v1',
        generatedAt: new Date().toISOString(),
        loadClass: 'REAL',
        note: 'County rows use HRSA AHRF county identities. Missing or unreconciled source values are withheld. Members and eligibles are point-in-time counts.',
        sourceNotes: attestation.sourceNotes,
        reconciliation: { status: 'PASS', claimAllowed: true, checks: attestation.checks },
        byState,
      };
      await fs.mkdir(path.dirname(this.ExportPath), { recursive: true });
      await fs.writeFile(this.ExportPath, generatedModule(payload), 'utf8');
      this.Status = 'SUCCEEDED';
    } catch (error) {
      this.Status = 'FAILED';
      this.ErrorMessage = error instanceof Error ? error.message : String(error);
    }
  }
}

export function ParseCountyAttestation(notes: string): Attestation {
  const guidance = 'Rebuild and reconcile the county snapshot with county-access-context before exporting.';
  try {
    const attestation = JSON.parse(notes) as Attestation;
    if (!Array.isArray(attestation.checks) || !Array.isArray(attestation.sourceNotes) ||
      !COUNTY_CHECK_IDS.every(id => attestation.checks.some(check => check.check_id === id && check.ok === true)) ||
      !attestation.checks.every(check => check.ok === true) ||
      !['Kentucky', 'Florida', 'AHRF'].every(source => attestation.sourceNotes.some(note => note.includes(source)))) {
      throw new Error(guidance);
    }
    return attestation;
  } catch {
    throw new Error(guidance);
  }
}
