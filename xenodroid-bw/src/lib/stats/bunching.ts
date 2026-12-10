import { fitLeastSquares } from './leastSquares.js';

type Band = { midpoint: number; count: number };

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function quantile(values: number[], fraction: number) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(fraction * (sorted.length - 1))];
}

/** Fit a cubic through adjacent histogram bands outside the two windows.
 *  The interval is a residual bootstrap conditional on observed window counts.
 *  Polynomial counterfactual design: https://eml.berkeley.edu/~saez/course/kleven_annualreview.pdf
 */
export function measureBunching(bands: Band[], threshold: number, window: number, seed: number, replicates = 399) {
  if (!Number.isFinite(threshold) || !(window > 0) || !Number.isInteger(replicates) || replicates < 20 ||
    bands.some(band => !Number.isFinite(band.midpoint) || !Number.isSafeInteger(band.count) || band.count < 0)) {
    throw new RangeError('Bunching requires finite thresholds, a positive window and valid histogram counts.');
  }
  const centered = bands.map(({ midpoint, count }) => ({ distance: (midpoint - threshold) / window, count }));
  const training = centered.filter(({ distance }) => distance < -1 || distance >= 1);
  const below = centered.filter(({ distance }) => distance >= -1 && distance < 0);
  const above = centered.filter(({ distance }) => distance >= 0 && distance < 1);
  if (below.length === 0 || above.length === 0 ||
    training.filter(({ distance }) => distance < 0).length < 3 ||
    training.filter(({ distance }) => distance > 0).length < 3) {
    throw new RangeError('Bunching requires observed bands on both sides of the window and counterfactual.');
  }
  const predictors = (distance: number) => [distance, distance ** 2, distance ** 3];
  const sample = training.map(({ distance, count }) => ({ predictors: predictors(distance), response: count }));
  const model = fitLeastSquares(sample);
  const fitted = sample.map(row => model.predict(row.predictors).expected);
  const residuals = sample.map((row, index) => row.response - fitted[index]);
  const expected = (modelFit: typeof model, windowBands: typeof below) =>
    windowBands.reduce((total, { distance }) => total + Math.max(0, modelFit.predict(predictors(distance)).expected), 0);
  const observedBelow = below.reduce((total, band) => total + band.count, 0);
  const observedAbove = above.reduce((total, band) => total + band.count, 0);
  const predictedBelow = expected(model, below);
  const predictedAbove = expected(model, above);
  const belowDeltas: number[] = [];
  const aboveDeltas: number[] = [];
  const draw = seededRandom(seed);
  for (let iteration = 0; iteration < replicates; iteration += 1) {
    const bootstrap = fitLeastSquares(sample.map((row, index) => ({
      predictors: row.predictors,
      response: Math.max(0, fitted[index] + residuals[Math.floor(draw() * residuals.length)]),
    })));
    belowDeltas.push(observedBelow - expected(bootstrap, below));
    aboveDeltas.push(expected(bootstrap, above) - observedAbove);
  }
  return {
    observedBelow,
    observedAbove,
    predictedBelow,
    predictedAbove,
    belowDifference: observedBelow - predictedBelow,
    aboveDifference: predictedAbove - observedAbove,
    belowRange: [quantile(belowDeltas, 0.025), quantile(belowDeltas, 0.975)],
    aboveRange: [quantile(aboveDeltas, 0.025), quantile(aboveDeltas, 0.975)],
  };
}
