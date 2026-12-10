import { EFFICIENCY_STAGE_RULES } from './efficiencyStageRules.js';
import AdmZip from 'adm-zip';
import { censusStateByFips } from './efficiencyCensusGeographies.js';
import type { EfficiencyStage, EfficiencyStageContext } from './efficiencyStage.js';

export const ASPEP_STATE_TABLE = 'https://www2.census.gov/programs-surveys/apes/data/GS00EMP02.zip';
const ASPEP_RELATED_TABLES = ['GS00EMP01', 'GS00EMP03'].map((name) =>
  new URL(`${name}.zip`, ASPEP_STATE_TABLE).href);
const UNBLOCK = 'Ask the Census Bureau to reconcile state and national FTE or provide corrected state-government function totals, then rerun the full FTE load.';
const aspepRules = EFFICIENCY_STAGE_RULES['efficiency-load-aspep-payroll'];

type Measure = 'fte' | 'payroll';
type StateFunctionRow = {
  state_code: string;
  function_code: string;
  year: number;
  measure: Measure;
  amount: number;
};

export function reconcileAspepStateTable(data: string, measure: Measure, firstYear: number = aspepRules.firstYear, lastYear: number = aspepRules.lastYear) {
  const [header, ...lines] = data.trimEnd().split(/\r?\n/);
  const fields = header.split('|');
  const amountField = measure === 'fte' ? 'FTE' : 'TOT_PAY';
  const required = ['#YEAR', 'ST', 'AGG_DESC', 'GOVTYPE', amountField, `${amountField}_F`];
  if (required.some((key) => !fields.includes(key)) || new Set(fields).size !== fields.length) {
    throw new Error('The ASPEP state table layout changed.');
  }
  const groups = new Map<string, Map<string, number>>();
  for (const line of lines) {
    const values = line.split('|');
    const field = (key: string) => values[fields.indexOf(key)];
    const year = Number(field('#YEAR'));
    if (year < firstYear || year > lastYear || field('GOVTYPE') !== aspepRules.governmentType) continue;
    const geocode = field('ST');
    const functionCode = field('AGG_DESC');
    const amount = field(amountField);
    if (!Number.isInteger(year) || !/^EP\d{4}$/.test(functionCode ?? '') ||
        (!censusStateByFips.has(geocode) && geocode !== '00') ||
        field(`${amountField}_F`) !== '' || !/^\d+$/.test(amount ?? '') ||
        !Number.isSafeInteger(Number(amount))) {
      throw new Error('The ASPEP state slice contains an invalid code, flagged value or missing amount.');
    }
    // Legacy standardized files include explicit zero placeholders for DC.
    // The state-government universe is the fifty state governments.
    if (geocode === '11') {
      if (Number(amount) !== 0) throw new Error('ASPEP state-government data unexpectedly includes a nonzero DC value.');
      continue;
    }
    const key = `${year}/${functionCode}`;
    const group = groups.get(key) ?? new Map<string, number>();
    if (group.has(geocode)) throw new Error(`ASPEP repeats state and national grain for ${key}.`);
    group.set(geocode, Number(amount));
    groups.set(key, group);
  }
  const yearFunctionCounts = new Map<number, number>();
  const rows: StateFunctionRow[] = [];
  const differences: string[] = [];
  for (const [key, values] of groups) {
    const [yearText, functionCode] = key.split('/');
    const year = Number(yearText);
    const control = values.get('00');
    if (values.size !== aspepRules.stateCount + 1 || control === undefined) {
      throw new Error(`ASPEP lacks a complete fifty-state and national slice for ${key}.`);
    }
    const stateRows = [...values].filter(([stateFips]) => stateFips !== '00');
    const total = stateRows.reduce((sum, [, amount]) => sum + amount, 0);
    if (!Number.isSafeInteger(total)) throw new Error(`ASPEP state control is outside the supported integer precision for ${key}.`);
    if (Math.abs(total - control) > aspepRules.exactMatchTolerance) differences.push(`${key}: published U.S. ${control}, state sum ${total}`);
    yearFunctionCounts.set(year, (yearFunctionCounts.get(year) ?? 0) + 1);
    for (const [stateFips, amount] of stateRows) {
      const stateCode = censusStateByFips.get(stateFips);
      if (!stateCode) throw new Error('ASPEP contains an unrecognized state code.');
      rows.push({ state_code: stateCode, function_code: functionCode, year, measure, amount });
    }
  }
  for (let year = firstYear; year <= lastYear; year += 1) {
    // The historical standardized release has 31 functions in 2010–2011
    // and 38 from 2012. The state and national controls have identical grain.
    const expected = year < aspepRules.functionRosterChangeYear ? aspepRules.earlyFunctionCount : aspepRules.laterFunctionCount;
    if (yearFunctionCounts.get(year) !== expected) throw new Error(`ASPEP lacks a complete function roster for ${year}.`);
  }
  return { rows: differences.length ? [] : rows, differences, controlCount: groups.size };
}

async function stageAspepMeasure(context: EfficiencyStageContext, measure: Measure): Promise<EfficiencyStage> {
  let asOfDate = '';
  const ruleParameters = EFFICIENCY_STAGE_RULES[measure === 'fte' ? 'efficiency-load-aspep-fte' : 'efficiency-load-aspep-payroll'];
  const unblock = measure === 'fte' ? UNBLOCK : 'Obtain and reconcile the complete Census GS00EMP02 state payroll archive.';
  try {
    const source = await context.client.FetchBytes(ASPEP_STATE_TABLE);
    await context.archive(source.finalUri, source.bytes);
    const releaseTime = Date.parse(source.lastModified ?? '');
    if (!Number.isFinite(releaseTime)) throw new Error('The ASPEP archive is missing its publisher modification date.');
    asOfDate = new Date(releaseTime).toISOString().slice(0, 10);
    const file = new AdmZip(source.bytes).getEntry('GS00EMP02.dat');
    if (!file) throw new Error('The ASPEP state table archive is missing GS00EMP02.dat.');
    const { rows, differences, controlCount } = reconcileAspepStateTable(file.getData().toString('utf8'), measure);
    if (differences.length) {
      if (measure === 'fte') {
        // Retain the associated combined and local tables for source review.
        // They are never substituted for the state-government measure.
        for (const uri of ASPEP_RELATED_TABLES) {
          const control = await context.client.FetchBytes(uri);
          await context.archive(control.finalUri, control.bytes);
        }
      }
      return { rows: {}, reconciled: false, ruleParameters, asOfDate, unblock,
        reason: `ASPEP ${measure} differs in ${differences.length} of ${controlCount} national controls: ${differences.join(' | ')}.` };
    }
    return { rows: { dso_state_function_year: rows }, reconciled: true, ruleParameters, asOfDate, unblock: '',
      reason: `ASPEP ${measure} matched ${controlCount} national function-year totals exactly for all fifty states, ${aspepRules.firstYear}–${aspepRules.lastYear}.` };
  } catch (error) {
    return { rows: {}, reconciled: false, ruleParameters, asOfDate, unblock,
      reason: error instanceof Error ? error.message : 'The ASPEP state table could not be staged.' };
  }
}

export function stageAspepPayroll(context: EfficiencyStageContext): Promise<EfficiencyStage> {
  return stageAspepMeasure(context, 'payroll');
}

export function stageAspepFte(context: EfficiencyStageContext): Promise<EfficiencyStage> {
  return stageAspepMeasure(context, 'fte');
}
