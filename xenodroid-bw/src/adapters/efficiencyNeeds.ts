import { EFFICIENCY_STAGE_RULES } from './efficiencyStageRules.js';
import AdmZip from 'adm-zip';
import { censusStateByFips } from './efficiencyCensusGeographies.js';
import type { EfficiencyStage, EfficiencyStageContext } from './efficiencyStage.js';

const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-load-needs'];
const CENSUS_FTP = 'https://www2.census.gov';
const UNBLOCK = 'Obtain the complete same-year Census state boundaries, county Gazetteer and ACS one-year B01001 and B17001 tables, then match the published controls.';
// Census Geographic Terms and Concepts, Area Measurement.
const CENSUS_SQUARE_METERS_PER_SQUARE_MILE = 2_589_988;
const US = '0100000US';

type Driver = 'LAND' | 'AGE' | 'POVERTY';
type YearValue = { state_code: string; year: number; driver_code: Driver; value: number };

function* records(text: string, required: string[], select: (columns: string[]) => boolean) {
  const [header, ...lines] = text.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
  const delimiter = header.includes('|') ? '|' : '\t';
  const fields = header.split(delimiter).map((field) => field.trim());
  const positions = required.map((field) => fields.indexOf(field));
  if (positions.some((position) => position < 0) || new Set(fields).size !== fields.length) {
    throw new Error('A Census need-covariate table layout changed.');
  }
  for (const line of lines) {
    const columns = line.split(delimiter);
    if (!select(columns)) continue;
    yield Object.fromEntries(required.map((field, index) => [field, columns[positions[index]]?.trim()]));
  }
}

function integer(raw: string | undefined) {
  if (!/^\d+$/.test(raw ?? '') || !Number.isSafeInteger(Number(raw))) {
    throw new Error('A required state estimate is missing, suppressed or outside integer precision.');
  }
  return Number(raw);
}

function readStateBoundaryLandAreas(bytes: Buffer) {
  if (bytes.length < 33) throw new Error('The Census state boundary table is truncated.');
  const count = bytes.readUInt32LE(4);
  const headerLength = bytes.readUInt16LE(8);
  const recordLength = bytes.readUInt16LE(10);
  if (headerLength < 33 || (headerLength - 33) % 32 !== 0 ||
      headerLength + count * recordLength > bytes.length || bytes[headerLength - 1] !== 0x0d) {
    throw new Error('The Census state boundary table has an invalid DBF record layout.');
  }
  const fields = new Map<string, { offset: number; size: number }>();
  let offset = 1; // Each record starts with its deletion marker.
  for (let position = 32; position < headerLength - 1; position += 32) {
    const name = bytes.toString('ascii', position, position + 11).split('\0')[0];
    const size = bytes[position + 16];
    fields.set(name, { offset, size });
    offset += size;
  }
  const stateField = fields.get('STATEFP');
  const areaField = fields.get('ALAND');
  if (offset !== recordLength || !stateField || !areaField) {
    throw new Error('The Census state boundary table does not publish STATEFP and ALAND as expected.');
  }
  const areas = new Map<string, number>();
  for (let index = 0; index < count; index += 1) {
    const start = headerLength + index * recordLength;
    if (bytes[start] !== 0x20) throw new Error('The Census state boundary table has a noncurrent record.');
    const field = ({ offset, size }: { offset: number; size: number }) =>
      bytes.toString('ascii', start + offset, start + offset + size).trim();
    const fips = field(stateField);
    if (!censusStateByFips.has(fips)) continue;
    if (areas.has(fips)) throw new Error('The Census state boundary table repeats a state.');
    areas.set(fips, integer(field(areaField)));
  }
  return areas;
}

export function reconcileLandArea(stateBoundary: Buffer, countyGazetteer: string, year: number): YearValue[] {
  const publishedAreas = readStateBoundaryLandAreas(stateBoundary);
  const countyAreas = new Map<string, number>();
  const counties = new Set<string>();
  for (const row of records(countyGazetteer, ['GEOID', 'ALAND'], () => true)) {
    const county = row.GEOID ?? '';
    const state = county.slice(0, 2);
    if (!censusStateByFips.has(state)) continue;
    if (!/^\d{5}$/.test(county) || counties.has(county)) {
      throw new Error(`The ${year} County Gazetteer has an invalid or repeated county.`);
    }
    counties.add(county);
    countyAreas.set(state, (countyAreas.get(state) ?? 0) + integer(row.ALAND));
  }
  if (publishedAreas.size !== censusStateByFips.size || countyAreas.size !== censusStateByFips.size) {
    throw new Error(`The ${year} Census land-area sources are missing a state or DC.`);
  }
  const rows: YearValue[] = [];
  for (const [fips, state_code] of censusStateByFips) {
    const control = publishedAreas.get(fips);
    const countySum = countyAreas.get(fips);
    if (control === undefined || control <= 0 || countySum === undefined ||
      Math.abs(countySum - control) > ruleParameters.landAreaToleranceSquareMeters) {
      throw new Error(`The ${year} county land-area sum does not match the published state boundary area for ${state_code}.`);
    }
    if (state_code !== 'DC') {
      const value = Number((control / CENSUS_SQUARE_METERS_PER_SQUARE_MILE).toFixed(3));
      rows.push({ state_code, year, driver_code: 'LAND', value });
    }
  }
  return rows;
}

const range = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => start + i);
const AGE_CELLS = range(1, 49);
const POVERTY_CELLS = [1, 2, 31];
const AGE_65_AND_OVER = [...range(20, 25), ...range(44, 49)];
const B01001 = 'B01001';
const B17001 = 'B17001';
type AcsTable = typeof B01001 | typeof B17001;

function sumCells(estimates: Map<number, number>, fields: number[]) {
  return fields.reduce((sum, field) => sum + (estimates.get(field) ?? NaN), 0);
}

function acsCountsAgree(control: number, observed: number) {
  return Math.abs(control - observed) <= ruleParameters.acsCountTolerance;
}

function readAcsRate(geo: string, estimates: Map<number, number>, table: AcsTable) {
  const denominator = estimates.get(1) ?? 0;
  if (denominator <= 0) throw new Error(`The ACS ${table} estimate population is missing for ${geo}.`);
  if (table === B17001) {
    if (!acsCountsAgree(denominator, sumCells(estimates, [2, 31]))) {
      throw new Error(`ACS poverty counts do not reconcile to the published universe for ${geo}.`);
    }
    return 100 * sumCells(estimates, [2]) / denominator;
  }
  if (!acsCountsAgree(denominator, sumCells(estimates, [2, 26])) ||
      !acsCountsAgree(estimates.get(2) ?? NaN, sumCells(estimates, range(3, 25))) ||
      !acsCountsAgree(estimates.get(26) ?? NaN, sumCells(estimates, range(27, 49)))) {
    throw new Error(`ACS age counts do not reconcile to the published population for ${geo}.`);
  }
  return 100 * sumCells(estimates, AGE_65_AND_OVER) / denominator;
}

export function reconcileAcsNeed(text: string, year: number, table: AcsTable): YearValue[] {
  const cellIds = table === B01001 ? AGE_CELLS : POVERTY_CELLS;
  const columns = cellIds.map((id) => `${table}_E${String(id).padStart(3, '0')}`);
  const byGeography = new Map<string, Map<number, number>>();
  const rows: YearValue[] = [];
  const driver_code = table === B01001 ? 'AGE' : 'POVERTY';
  for (const row of records(text, ['GEO_ID', ...columns], ([geo]) =>
    geo === US || /^0400000US\d{2}$/.test(geo))) {
    const geo = row.GEO_ID ?? '';
    const state = censusStateByFips.get(geo.slice(-2));
    if (geo !== US && !state) continue;
    if (byGeography.has(geo)) throw new Error(`The ${year} ACS ${table} table repeats geography ${geo}.`);
    const estimates = new Map(cellIds.map((id, index) => [id, integer(row[columns[index]])]));
    const value = readAcsRate(geo, estimates, table);
    byGeography.set(geo, estimates);
    if (state && state !== 'DC') rows.push({ state_code: state, year, driver_code, value });
  }
  const national = byGeography.get(US);
  if (!national || byGeography.size !== censusStateByFips.size + 1) {
    throw new Error(`The ${year} ACS ${table} table is missing a state, DC, or the national control.`);
  }
  const states = [...byGeography].filter(([geo]) => geo !== US).map(([, estimates]) => estimates);
  for (const cell of cellIds) {
    const stateSum = states.reduce((sum, estimates) => sum + (estimates.get(cell) ?? NaN), 0);
    if (!acsCountsAgree(national.get(cell) ?? NaN, stateSum)) {
      throw new Error(`The ${year} ACS ${table} state estimates do not match the national control for cell ${cell}.`);
    }
  }
  return rows;
}

async function archiveCensusFile(context: EfficiencyStageContext, uri: string) {
  const response = await context.client.FetchBytes(uri);
  await context.archive(response.finalUri, response.bytes);
  return response;
}

function acsUri(year: number, table: AcsTable) {
  return `${CENSUS_FTP}/programs-surveys/acs/summary_file/${year}/table-based-SF/data/1YRData/acsdt1y${year}-${table.toLowerCase()}.dat`;
}

async function readCensusLandFiles(context: EfficiencyStageContext, year: number) {
  const stateName = `cb_${year}_us_state_20m`;
  const countyName = `${year}_Gaz_counties_national`;
  const boundary = await archiveCensusFile(context, `${CENSUS_FTP}/geo/tiger/GENZ${year}/shp/${stateName}.zip`);
  const gazetteer = await archiveCensusFile(context,
    `${CENSUS_FTP}/geo/docs/maps-data/data/gazetteer/${year}_Gazetteer/${countyName}.zip`);
  const stateTable = new AdmZip(boundary.bytes).getEntry(`${stateName}.dbf`);
  const countyTable = new AdmZip(gazetteer.bytes).getEntries().find((entry) =>
    entry.entryName.toLowerCase() === `${countyName.toLowerCase()}.txt`);
  if (!stateTable || !countyTable) throw new Error(`The ${year} Census land-area archives are missing the named state or county table.`);
  return reconcileLandArea(stateTable.getData(), countyTable.getData().toString('utf8'), year);
}

export async function stageNeeds(context: EfficiencyStageContext): Promise<EfficiencyStage> {
  let asOfDate = '';
  try {
    const rows: YearValue[] = [];
    for (let year = ruleParameters.firstYear; year <= ruleParameters.lastYear; year += 1) {
      rows.push(...await readCensusLandFiles(context, year));
      for (const table of [B01001, B17001] as const) {
        const source = await archiveCensusFile(context, acsUri(year, table));
        rows.push(...reconcileAcsNeed(source.bytes.toString('utf8'), year, table));
        const date = Date.parse(source.lastModified ?? '');
        if (!Number.isFinite(date)) throw new Error(`The ${year} ACS source is missing its publisher modification date.`);
        asOfDate = [asOfDate, new Date(date).toISOString().slice(0, 10)].sort().at(-1) ?? '';
      }
    }
    return {
      rows: { dso_state_need_year: rows }, reconciled: true, ruleParameters, asOfDate, unblock: '',
      reason: `Reconciled ${rows.length} fifty-state values for ${ruleParameters.firstYear}–${ruleParameters.lastYear}: Census land area (square miles), ACS age 65 or older (percent), and ACS poverty among people for whom status is determined (percent). Same-vintage county land areas matched state boundaries exactly; ACS counts matched published state and national totals.`,
    };
  } catch (error) {
    return {
      rows: {}, reconciled: false, ruleParameters, asOfDate, unblock: UNBLOCK,
      reason: error instanceof Error ? error.message : 'Census need covariates could not be staged.',
    };
  }
}
