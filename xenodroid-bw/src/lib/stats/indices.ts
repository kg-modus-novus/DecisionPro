export function percentChange(base: number, current: number) {
  if (!(base > 0) || !Number.isFinite(base) || !Number.isFinite(current)) {
    throw new RangeError('Percent change requires a finite positive base and a finite current value.');
  }
  return (current - base) / base * 100;
}

export function measureIndexedGrowth(options: {
  base: number;
  current: number;
  basePopulation: number;
  population: number;
  basePrice: number;
  price: number;
  buffer: number;
}) {
  if (!Number.isFinite(options.buffer) || options.buffer < 0 ||
    !(options.population > 0 && options.price > 0)) {
    throw new RangeError('Growth indices require positive population and price values and a nonnegative buffer.');
  }
  const populationPercent = percentChange(options.basePopulation, options.population);
  const pricePercent = percentChange(options.basePrice, options.price);
  const factor = (1 + populationPercent / 100) * (1 + pricePercent / 100);
  const baselinePercent = percentChange(1, factor * (1 + options.buffer));
  const growthPercent = percentChange(options.base, options.current);
  return {
    populationPercent,
    pricePercent,
    baselinePercent,
    growthPercent,
    realPerResidentIndex: 100 * (options.current / options.base) / factor,
    residualPercentPoints: growthPercent - baselinePercent,
  };
}
