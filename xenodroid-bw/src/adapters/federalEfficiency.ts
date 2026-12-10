import { EFFICIENCY_STAGE_RULES } from './efficiencyStageRules.js';
import { CENSUS_POPULATION_SOURCE_URIS } from '../lib/efficiencyPublisherCitations.js';
import AdmZip from 'adm-zip';
import { censusStateByFips as states } from './efficiencyCensusGeographies.js';
import type { EfficiencyRuleParameters } from './efficiencyStageRules.js';
import type { EfficiencyStageContext, EfficiencyStage } from './efficiencyStage.js';
import { ParseCsvRecords } from './operationalPublicSources.js';

const census = 'https://www2.census.gov/programs-surveys/';
export const federalUris = {
  aspep: census + 'apes/data/GS00EMP02.zip',
  asfin: census + 'state/data/GS00STATEFIN01.zip',
  population: CENSUS_POPULATION_SOURCE_URIS[1],
  historicalPopulation: CENSUS_POPULATION_SOURCE_URIS[0],
  prices: 'https://fred.stlouisfed.org/graph/fredgraph.csv',
};
type Row = Record<string, unknown>;
async function read(ctx: EfficiencyStageContext, url: string) {
  const r = await ctx.client.FetchBytes(url);
  await ctx.archive(url, r.bytes);
  return r.bytes;
}
const asOf = () => new Date().toISOString().slice(0, 10);
function success(ruleParameters: EfficiencyRuleParameters, rows: EfficiencyStage['rows'], reason: string): EfficiencyStage {
  return { reconciled: true, ruleParameters, rows, asOfDate: asOf(), reason, unblock: '' };
}

export async function stageFunctionSurvey(ctx: EfficiencyStageContext) {
  const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-load-asfin'];
  const zip = new AdmZip(await read(ctx, federalUris.asfin));
  const file = zip.getEntries().find((e) => e.entryName.endsWith('.dat'));
  if (!file) throw new Error('Census survey public-use data member is absent.');
  const [header, ...lines] = file.getData().toString('utf8').trimEnd().split(/\r?\n/);
  const fields = header.split('|');
  const groups = new Map<string, { national: number | undefined; rows: Map<string, number> }>();
  for (const line of lines) {
    const values = line.split('|');
    const field = (k: string) => values[fields.indexOf(k)];
    const year = Number(field('#YEAR'));
    if (year < ruleParameters.firstYear || field('GOVTYPE') !== ruleParameters.governmentType) continue;
    if (!field('AGG_DESC_LABEL').startsWith('Expenditure')) continue;
    {
      const measure = 'expenditure';
      const column = 'AMOUNT';
      if (field(column + '_F') || !/^-?\d+$/.test(field(column)))
        throw new Error('Census measure has an unconfirmed publication flag or missing value.');
      const key = [year, field('AGG_DESC'), measure].join('|');
      const group = groups.get(key) ?? { national: undefined, rows: new Map<string, number>() };
      const geo = field('ST');
      if (geo === '00') {
        if (group.national !== undefined) throw new Error('Census national control is duplicated for ' + key);
        group.national = Number(field(column));
      } else if (states.has(geo) && geo !== '11') {
        if (group.rows.has(geo)) throw new Error('Census state and function grain is repeated.');
        group.rows.set(geo, Number(field(column)));
      }
      groups.set(key, group);
    }
  }
  const rows: Row[] = [];
  let maxDifference = 0;
  for (const [key, group] of groups) {
    const [year, fn, measure] = key.split('|');
    const diff = Math.abs([...group.rows.values()].reduce((a, b) => a + b, 0) - (group.national ?? NaN));
    // Independently rounded whole-unit cells can differ by at most half
    // a unit per component and half a unit for the published national cell.
    if (group.rows.size !== ruleParameters.stateCount || !Number.isFinite(diff) || diff > ruleParameters.nationalControlToleranceUnits)
      throw new Error(
        `Census ASFIN ${year} ${fn} ${measure}: ${group.rows.size} state values; discrepancy ${diff} publisher units against national control. Confirm the national aggregation method.`,
      );
    maxDifference = Math.max(maxDifference, diff);
    for (const [state, v] of group.rows)
      rows.push({ state_code: states.get(state), function_code: fn, year: +year, measure, amount: v * 1000 });
  }
  if (!rows.length) throw new Error('No Census state-function controls.');
  return success(
    ruleParameters,
    { dso_state_function_year: rows },
    `${groups.size} national controls compared with fifty-state sums; maximum difference ${maxDifference} published units.`,
  );
}

export async function stagePopulation(ctx: EfficiencyStageContext) {
  const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-load-population'];
  const out: Row[] = [];
  for (const url of [federalUris.historicalPopulation, federalUris.population]) {
    const rows = ParseCsvRecords((await read(ctx, url)).toString('latin1'));
    const national = rows.find((r) => Number(r.sumlev) === 10);
    if (!national) throw new Error('No Census national population control.');
    for (const key of Object.keys(national).filter((k) => /^popestimate\d{4}$/.test(k))) {
      const stateRows = rows.filter((r) => Number(r.sumlev) === 40 && states.has(r.state.padStart(2, '0')));
      if (
        new Set(stateRows.map((r) => r.state)).size !== ruleParameters.stateAndDistrictCount ||
        stateRows.length !== ruleParameters.stateAndDistrictCount ||
        !/^\d+$/.test(national[key]) || stateRows.some((r) => !/^\d+$/.test(r[key])) ||
        Math.abs(stateRows.reduce((n, r) => n + Number(r[key]), 0) - Number(national[key])) > ruleParameters.nationalControlTolerance
      )
        throw new Error('The fifty states and DC do not reconcile to the Census population control for ' + key);
      for (const r of stateRows.filter((r) => Number(r.state) !== 11))
        out.push({
          state_code: states.get(r.state.padStart(2, '0')),
          year: Number(key.slice(-4)),
          population: Number(r[key]),
        });
    }
  }
  return success(
    ruleParameters,
    { dso_state_population_year: out },
    `${out.length / ruleParameters.stateCount} annual population totals matched Census including DC; fifty states retained for comparison.`,
  );
}

export async function stagePrices(ctx: EfficiencyStageContext) {
  const ruleParameters = EFFICIENCY_STAGE_RULES['efficiency-load-prices'];
  const rows: Row[] = [];
  for (const [id, frequency] of [
    ['GDPDEF', ruleParameters.quarterCount],
    ['CPIAUCNS', ruleParameters.monthCount],
  ] as const) {
    const url = federalUris.prices + '?id=' + id;
    const details = ParseCsvRecords((await read(ctx, url)).toString());
    const annual = ParseCsvRecords((await read(ctx, url + '&fq=Annual&fam=avg')).toString());
    for (const r of annual) {
      const year = Number(r.observation_date?.slice(0, 4));
      if (!(year >= ruleParameters.firstYear && year < new Date().getUTCFullYear())) continue;
      const periods = details.filter(
        (d) => d.observation_date.startsWith(String(year)) && Number(d[id.toLowerCase()]) > 0,
      );
      // The October 2025 CPI was not published. FRED's eleven-month annual
      // average controls the same available-month population in that year.
      const expected =
        id === 'CPIAUCNS' && year === ruleParameters.cpiShortYear && !periods.some((d) => d.observation_date === '2025-10-01')
          ? ruleParameters.cpiShortYearMonthCount
          : frequency;
      const value = Number(r[id.toLowerCase()]);
      if (
        periods.length !== expected ||
        !(value > 0) ||
        Math.abs(periods.reduce((n, d) => n + Number(d[id.toLowerCase()]), 0) / expected - value) > ruleParameters.annualAverageTolerance
      )
        throw new Error(`Annual ${id} control differs from ${year} published subperiods.`);
      rows.push({ year, index_code: id, index_value: value });
    }
  }
  if (rows.length !== 2 * (new Date().getUTCFullYear() - ruleParameters.firstYear))
    throw new Error('The price time series do not span all completed years since 2010.');
  return success(
    ruleParameters,
    { dso_price_index_year: rows },
    `${rows.length} annual price values matched averages of their published subperiods within half the last displayed decimal.`,
  );
}
