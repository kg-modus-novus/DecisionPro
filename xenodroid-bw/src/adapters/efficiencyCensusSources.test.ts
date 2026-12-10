import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAspepStateTable } from './aspepEfficiency.js';
import { censusStateByFips } from './efficiencyCensusGeographies.js';
import { reconcileAcsNeed, reconcileLandArea } from './efficiencyNeeds.js';

const states = [...censusStateByFips.keys()];

function employmentTable({ difference = 0, dc = 0 } = {}) {
  const rows = ['#YEAR|ST|AGG_DESC|GOVTYPE|FTE|FTE_F|TOT_PAY|TOT_PAY_F'];
  for (let index = 1; index <= 38; index += 1) {
    const functionCode = `EP${String(index).padStart(4, '0')}`;
    for (const state of states) {
      rows.push(`2017|${state}|${functionCode}|002|${state === '11' ? dc : 10}||${state === '11' ? dc : 1000}|`);
    }
    rows.push(`2017|00|${functionCode}|002|${500 + (index === 1 ? difference : 0)}||50000|`);
  }
  return rows.join('\n');
}

test('ASPEP confirms all state payroll and FTE totals and excludes zero DC placeholders', () => {
  const payroll = reconcileAspepStateTable(employmentTable(), 'payroll', 2017, 2017);
  const fte = reconcileAspepStateTable(employmentTable(), 'fte', 2017, 2017);
  assert.equal(payroll.controlCount, 38);
  assert.equal(payroll.rows.length, 1900);
  assert.equal(fte.rows.length, 1900);
  assert.ok(payroll.rows.every((row) => row.amount === 1000 && row.state_code !== 'DC'));
  assert.ok(fte.rows.every((row) => row.amount === 10 && row.state_code !== 'DC'));
});

test('an ASPEP FTE control failure withholds the entire FTE slice and leaves payroll independently reconcilable', () => {
  const data = employmentTable({ difference: 1 });
  assert.deepEqual(reconcileAspepStateTable(data, 'fte', 2017, 2017), {
    controlCount: 38, rows: [], differences: ['2017/EP0001: published U.S. 501, state sum 500'],
  });
  assert.equal(reconcileAspepStateTable(data, 'payroll', 2017, 2017).rows.length, 1900);
  assert.throws(() => reconcileAspepStateTable(employmentTable({ dc: 1 }), 'fte', 2017, 2017), /nonzero DC/);
});

test('Census land-area covariates match the exact county sums before conversion to square miles', () => {
  const headerLength = 97;
  const recordLength = 17;
  const stateDbf = Buffer.alloc(headerLength + states.length * recordLength);
  stateDbf.writeUInt32LE(states.length, 4);
  stateDbf.writeUInt16LE(headerLength, 8);
  stateDbf.writeUInt16LE(recordLength, 10);
  stateDbf.write('STATEFP', 32, 'ascii');
  stateDbf[48] = 2;
  stateDbf.write('ALAND', 64, 'ascii');
  stateDbf[80] = 14;
  stateDbf[96] = 0x0d;
  const counties = ['GEOID\tALAND'];
  for (const [index, fips] of states.entries()) {
    stateDbf.write(` ${fips}       2589988`, headerLength + index * recordLength, 'ascii');
    counties.push(`${fips}001\t1294994`, `${fips}003\t1294994`);
  }
  const rows = reconcileLandArea(stateDbf, counties.join('\n'), 2025);
  assert.equal(rows.length, 50);
  assert.ok(rows.every((row) => row.driver_code === 'LAND' && row.value === 1 && row.state_code !== 'DC'));
  assert.throws(() => reconcileLandArea(stateDbf, counties.join('\n').replace('1294994', '1294995'), 2025), /does not match/);
});

test('ACS covariates require matching published counts and use the proper population universes', () => {
  const ageCells = Array.from({ length: 49 }, (_, index) => {
    const cell = index + 1;
    return cell === 1 ? 46 : (cell === 2 || cell === 26 ? 23 : 1);
  });
  const ageHeader = ageCells.map((_, index) => `B01001_E${String(index + 1).padStart(3, '0')}`);
  const age = [
    `GEO_ID|${ageHeader.join('|')}`,
    ...states.map((fips) => `0400000US${fips}|${ageCells.join('|')}`),
    `0100000US|${ageCells.map((value) => value * states.length).join('|')}`,
  ].join('\n');
  const rates = reconcileAcsNeed(age, 2025, 'B01001');
  assert.equal(rates.length, 50);
  assert.ok(rates.every((row) => row.driver_code === 'AGE' && row.value === 1200 / 46));

  const povertyHeader = 'GEO_ID|B17001_E001|B17001_E002|B17001_E031';
  const povertyRows = states.map((fips) => `0400000US${fips}|100|20|80`);
  const poverty = [povertyHeader, ...povertyRows, '0100000US|5100|1020|4080'].join('\n');
  assert.ok(reconcileAcsNeed(poverty, 2025, 'B17001').every((row) => row.driver_code === 'POVERTY' && row.value === 20));
  const mismatched = [povertyHeader, ...povertyRows, '0100000US|5101|1020|4081'].join('\n');
  assert.throws(() => reconcileAcsNeed(mismatched, 2025, 'B17001'), /national control/);
});
