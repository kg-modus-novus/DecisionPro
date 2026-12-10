// Public citations for the inputs retained under each registered warehouse request.
export const FRED_PRICE_SOURCE_URIS = [
  'https://fred.stlouisfed.org/series/CPIAUCNS',
  'https://fred.stlouisfed.org/series/GDPDEF',
] as const;

export const CENSUS_POPULATION_SOURCE_URIS = [
  'https://www2.census.gov/programs-surveys/popest/datasets/2010-2019/national/totals/nst-est2019-alldata.csv',
  'https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/state/totals/NST-EST2025-ALLDATA.csv',
] as const;

const legacyFredPriceSource = 'https://fred.stlouisfed.org/graph/?id=CPIAUCNS,GDPDEF';
const fredPriceRequest = 'efficiency-load-prices';

export function readPublicEfficiencySourceUris(requestId: string, archiveSourceUri: string): readonly string[] {
  if (requestId === fredPriceRequest &&
    (archiveSourceUri === legacyFredPriceSource || archiveSourceUri === FRED_PRICE_SOURCE_URIS[0])) {
    return FRED_PRICE_SOURCE_URIS;
  }
  // The population load reconciles both Census files and commits them as one snapshot.
  if (requestId === 'efficiency-load-population' && archiveSourceUri === CENSUS_POPULATION_SOURCE_URIS[1]) {
    return CENSUS_POPULATION_SOURCE_URIS;
  }
  if (requestId === 'efficiency-load-needs' && archiveSourceUri === 'https://www.census.gov/programs-surveys/acs/data.html') {
    return [
      archiveSourceUri,
      'https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.html',
      'https://www.census.gov/geographies/mapping-files/time-series/geo/cartographic-boundary.html',
    ];
  }
  return [];
}
