type Sample = { predictors: number[]; response: number };

function dot(left: number[], right: number[]) {
  return left.reduce((sum, value, index) => sum + value * right[index], 0);
}

// NIST/SEMATECH table at p = .975. Use the next lower tabulated df for
// conservative intervals at untabulated degrees of freedom.
// https://www.itl.nist.gov/div898/handbook/eda/section3/eda3672.htm
const criticalValues = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
  2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042,
];

function criticalValue(degreesOfFreedom: number) {
  if (degreesOfFreedom <= 30) return criticalValues[degreesOfFreedom - 1];
  if (degreesOfFreedom >= 100) return 1.984;
  if (degreesOfFreedom >= 80) return 1.990;
  if (degreesOfFreedom >= 60) return 2.000;
  if (degreesOfFreedom >= 50) return 2.009;
  if (degreesOfFreedom >= 40) return 2.021;
  return 2.042;
}

/** Fit an intercept and predictors by Householder QR on standardized columns. */
export function fitLeastSquares(samples: Sample[]) {
  const predictorCount = samples[0]?.predictors.length ?? 0;
  const parameterCount = predictorCount + 1;
  if (samples.length <= parameterCount || samples.some(({ predictors, response }) =>
    predictors.length !== predictorCount || !Number.isFinite(response) || !predictors.every(Number.isFinite))) {
    throw new RangeError('Linear fit requires a finite rectangular sample with residual degrees of freedom.');
  }
  const offsets = Array.from({ length: predictorCount }, (_, column) =>
    samples.reduce((sum, row) => sum + row.predictors[column], 0) / samples.length);
  const scales = offsets.map((offset, column) =>
    Math.hypot(...samples.map(row => row.predictors[column] - offset)));
  if (scales.some(scale => !(scale > 0) || !Number.isFinite(scale))) {
    throw new RangeError('Linear fit has a constant or unbounded predictor.');
  }
  const design = (values: number[]) => [1, ...values.map((value, index) => (value - offsets[index]) / scales[index])];
  const upper = samples.map(row => design(row.predictors));
  const response = samples.map(row => row.response);
  for (let column = 0; column < parameterCount; column += 1) {
    const vector = upper.slice(column).map(row => row[column]);
    const norm = Math.hypot(...vector);
    if (norm < 1e-10) throw new RangeError('Linear fit has linearly dependent predictors.');
    vector[0] += Math.sign(vector[0] || 1) * norm;
    const scale = 2 / dot(vector, vector);
    for (let target = column; target < parameterCount; target += 1) {
      const projection = scale * dot(vector, upper.slice(column).map(row => row[target]));
      vector.forEach((value, index) => { upper[column + index][target] -= projection * value; });
    }
    const projection = scale * dot(vector, response.slice(column));
    vector.forEach((value, index) => { response[column + index] -= projection * value; });
  }
  const standardizedCoefficients = Array<number>(parameterCount).fill(0);
  for (let index = parameterCount - 1; index >= 0; index -= 1) {
    standardizedCoefficients[index] = (response[index] -
      dot(upper[index].slice(index + 1), standardizedCoefficients.slice(index + 1))) / upper[index][index];
  }
  const slopes = scales.map((scale, index) => standardizedCoefficients[index + 1] / scale);
  const coefficients = [standardizedCoefficients[0] - dot(slopes, offsets), ...slopes];
  const errors = response.slice(parameterCount);
  const residualStandardDeviation = Math.sqrt(dot(errors, errors) / errors.length);

  function predict(predictors: number[]) {
    if (predictors.length !== predictorCount || !predictors.every(Number.isFinite)) {
      throw new RangeError('Prediction requires the fitted predictor dimensions and finite values.');
    }
    const row = design(predictors);
    const transformed: number[] = [];
    for (let index = 0; index < parameterCount; index += 1) {
      const projection = transformed.reduce((sum, value, earlier) => sum + value * upper[earlier][index], 0);
      transformed.push((row[index] - projection) / upper[index][index]);
    }
    const expected = dot(row, standardizedCoefficients);
    const radius = criticalValue(errors.length) * residualStandardDeviation * Math.sqrt(1 + dot(transformed, transformed));
    return { expected, low: expected - radius, high: expected + radius };
  }

  return { coefficients, residualStandardDeviation, predict };
}

export function predictLeaveOneOut(samples: Sample[]) {
  return samples.map((row, index) => fitLeastSquares(samples.filter((_, other) => other !== index)).predict(row.predictors));
}
