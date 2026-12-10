import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measureBunching } from './bunching.js';
import { measureIndexedGrowth, percentChange } from './indices.js';
import { fitLeastSquares, predictLeaveOneOut } from './leastSquares.js';

function close(actual: number, expected: number, tolerance = 1e-8) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

test('reproduces the certified NIST Longley estimates using QR', () => {
  // NIST StRD Longley.dat: https://www.itl.nist.gov/div898/strd/lls/data/LINKS/DATA/Longley.dat
  const data = [
    [60323, 83.0, 234289, 2356, 1590, 107608, 1947],
    [61122, 88.5, 259426, 2325, 1456, 108632, 1948],
    [60171, 88.2, 258054, 3682, 1616, 109773, 1949],
    [61187, 89.5, 284599, 3351, 1650, 110929, 1950],
    [63221, 96.2, 328975, 2099, 3099, 112075, 1951],
    [63639, 98.1, 346999, 1932, 3594, 113270, 1952],
    [64989, 99.0, 365385, 1870, 3547, 115094, 1953],
    [63761, 100.0, 363112, 3578, 3350, 116219, 1954],
    [66019, 101.2, 397469, 2904, 3048, 117388, 1955],
    [67857, 104.6, 419180, 2822, 2857, 118734, 1956],
    [68169, 108.4, 442769, 2936, 2798, 120445, 1957],
    [66513, 110.8, 444546, 4681, 2637, 121950, 1958],
    [68655, 112.6, 482704, 3813, 2552, 123366, 1959],
    [69564, 114.2, 502601, 3931, 2514, 125368, 1960],
    [69331, 115.7, 518173, 4806, 2572, 127852, 1961],
    [70551, 116.9, 554894, 4007, 2827, 130081, 1962],
  ];
  const fit = fitLeastSquares(data.map(([response, ...predictors]) => ({ response, predictors })));
  const certified = [-3482258.63459582, 15.0618722713733, -0.035819179292591,
    -2.02022980381683, -1.03322686717359, -0.0511041056535807, 1829.15146461355];
  fit.coefficients.forEach((value, index) => close(value, certified[index], Math.abs(certified[index]) * 1e-9));
  close(fit.residualStandardDeviation, 304.854073561965);
});

test('leave-one-out excludes its prediction target and rejects singular designs', () => {
  const samples = [0, 1, 2, 3, 4, 5].map(value => ({ predictors: [value], response: 5 + 2 * value }));
  samples[2].response = 999;
  const predictions = predictLeaveOneOut(samples);
  close(predictions[2].expected, 9);
  close(predictions[2].low, 9);
  close(predictions[2].high, 9);
  assert.throws(() => fitLeastSquares(samples.map(row => ({ ...row, predictors: [1] }))), RangeError);
});

test('matches the published BLS 12-month CPI example and compounds population, prices and buffer', () => {
  // BLS CPI percent changes, table 2: https://www.bls.gov/cpi/factsheets/calculating-percent-changes.htm
  assert.equal(percentChange(278.802, 296.797).toFixed(1), '6.5');
  const result = measureIndexedGrowth({
    base: 100, current: 140, basePopulation: 100, population: 110, basePrice: 100, price: 120, buffer: 0.05,
  });
  close(result.baselinePercent, 38.6);
  close(result.realPerResidentIndex, 140 / 1.32);
  close(result.residualPercentPoints, 1.4);
  assert.throws(() => percentChange(0, 1), RangeError);
});

test('recovers known masses from an exact polynomial histogram and rejects missing windows', () => {
  // A unit-test histogram with known counterfactual. The polynomial specification
  // follows Kleven (2016), https://eml.berkeley.edu/~saez/course/kleven_annualreview.pdf
  const bands = Array.from({ length: 16 }, (_, index) => {
    const midpoint = index - 7.5;
    return { midpoint, count: 400 + index ** 2 + (midpoint === -0.5 ? 50 : midpoint === 0.5 ? -25 : 0) };
  });
  const result = measureBunching(bands, 0, 1, 77);
  close(result.belowDifference, 50);
  close(result.aboveDifference, 25);
  result.belowRange.forEach(value => close(value, 50));
  result.aboveRange.forEach(value => close(value, 25));
  assert.deepEqual(result, measureBunching(bands, 0, 1, 77));
  assert.throws(() => measureBunching(bands.slice(0, 7), 0, 1, 77), RangeError);
});
