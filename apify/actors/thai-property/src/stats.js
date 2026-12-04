// Market figures per project and per district: asking prices per m², rents, gross yield, supply and
// how listings come and go between runs. All prices are asking prices: Thailand publishes no sale
// prices per unit.

// Rounded to a step (1000, 10, 0.1…) without float noise such as 7.1000000000000005.
const round = (n, step = 1) => (Number.isFinite(n) ? Number((Math.round(n / step) * step).toFixed(step < 1 ? String(step).split('.')[1].length : 0)) : null);

export function quantile(values, q) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
export const median = (values) => quantile(values, 0.5);

// A project's name the same way however agencies write it: "The Base Central Pattaya",
// "Base Central Pattaya" and "THE BASE central-pattaya" are one key.
export const projectKey = (name) => String(name ?? '')
  .normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
  .replace(/&/g, ' and ').replace(/\b(the|condominium|condo|residence|residences)\b/g, ' ')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Listings whose size or price cannot be right are left out of the figures (not out of the data):
// a 3 m² condo or a ฿5,000 sale price is a typo or a parking spot.
export function usableForStats(listing) {
  const { sizeSqm: sqm, price, transaction } = listing;
  if (!(sqm >= 15 && sqm <= 1500) || !(price > 0)) return false;
  if (transaction === 'sale') return price >= 300000;
  return price >= 2000 && price <= 2000000;
}

// Robust middle of a set: drop the values beyond 3 interquartile ranges, which are almost always
// mistakes (a rent typed as a sale price, a missing zero).
function trimmed(all) {
  // First drop what is more than 3 times off the median (works with few values), then the far
  // ends of what is left.
  const mid = median(all);
  const values = mid ? all.filter((v) => v >= mid / 3 && v <= mid * 3) : all;
  const q1 = quantile(values, 0.25);
  const q3 = quantile(values, 0.75);
  if (q1 == null) return [];
  const spread = (q3 - q1) || q1 * 0.1;
  return values.filter((v) => v >= q1 - 3 * spread && v <= q3 + 3 * spread);
}

function summarize(listings) {
  const sale = listings.filter((l) => l.transaction === 'sale' && usableForStats(l));
  const rent = listings.filter((l) => l.transaction === 'rent' && usableForStats(l));
  const salePsm = trimmed(sale.map((l) => l.price / l.sizeSqm));
  const rentPsm = trimmed(rent.map((l) => l.price / l.sizeSqm));
  const medianSalePsm = median(salePsm);
  const medianRentPsm = median(rentPsm);
  return {
    saleListings: listings.filter((l) => l.transaction === 'sale').length,
    rentListings: listings.filter((l) => l.transaction === 'rent').length,
    medianSalePricePerSqm: round(medianSalePsm, 10),
    salePricePerSqmLow: round(quantile(salePsm, 0.25), 10),
    salePricePerSqmHigh: round(quantile(salePsm, 0.75), 10),
    medianSalePrice: round(median(sale.map((l) => l.price)), 1000),
    medianSaleSizeSqm: round(median(sale.map((l) => l.sizeSqm)), 0.1),
    medianRentPerSqm: round(medianRentPsm, 1),
    medianRent: round(median(rent.map((l) => l.price)), 100),
    // Gross yield: a year of the typical rent per m² against the typical sale price per m².
    grossYieldPercent: medianSalePsm && medianRentPsm && sale.length >= 3 && rent.length >= 3
      ? round((medianRentPsm * 12 * 100) / medianSalePsm, 0.1) : null,
    newSinceLastRun: listings.filter((l) => l.isNewSinceLastRun).length,
    priceCutsSinceLastRun: listings.filter((l) => l.priceChange != null && l.priceChange < 0).length,
    medianDaysListed: round(median(listings.map((l) => l.daysListed))),
  };
}

// The market a project belongs to: off plan (under construction), new (completed in the last two
// years, mostly developer stock) or resale. Off-plan and new projects list every unit and have no
// rents yet, so they would distort the figures of the resale market.
export function projectSegment(info = {}, now = new Date()) {
  const construction = String(info.construction ?? '');
  if (/off ?plan|under construction|pre-?sale/i.test(construction)) return 'off plan';
  const year = info.completedYear ?? info.yearBuilt;
  // A completion year still ahead: the building is being built, whatever the site's label says.
  if (year && year > now.getUTCFullYear()) return 'off plan';
  if (/completed/i.test(construction) || year) {
    if (year && year >= now.getUTCFullYear() - 1) return 'new';
    return 'resale';
  }
  return null;
}

const groupBy = (items, keyOf) => {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (key == null || key === '') continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
};

const mostCommon = (values) => {
  const counts = new Map();
  for (const v of values) if (v != null) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

// One record per project. `details` are the project facts from a listing page (developer, year,
// units, nearest beach); `removed` counts listings of the project that were gone in this run.
export function projectRecords(listings, { details = {}, removed = {} } = {}) {
  return [...groupBy(listings, (l) => l.projectKey).entries()].map(([key, items]) => {
    const info = details[key] ?? {};
    const figures = summarize(items);
    const units = info.units ?? null;
    return {
      recordType: 'project',
      project: mostCommon(items.map((l) => l.project)),
      projectKey: key,
      district: mostCommon(items.map((l) => l.district)),
      city: mostCommon(items.map((l) => l.city)),
      latitude: items.find((l) => l.latitude != null)?.latitude ?? null,
      longitude: items.find((l) => l.longitude != null)?.longitude ?? null,
      developer: info.developer ?? null,
      segment: projectSegment(info),
      construction: info.construction ?? null,
      completedYear: info.completedYear ?? null,
      floors: info.floors ?? null,
      buildings: info.buildings ?? null,
      units,
      nearestLandmark: info.nearestLandmark ?? null,
      nearestLandmarkKm: info.nearestLandmarkKm ?? null,
      nearestStation: info.nearestStation ?? null,
      nearestStationLine: info.nearestStationLine ?? null,
      nearestStationKm: info.nearestStationKm ?? null,
      nearestStationSource: info.nearestStationSource ?? null,
      ...figures,
      removedSinceLastRun: removed[key] ?? 0,
      // Sale listings per 100 units: how much of the building is on offer (duplicates included).
      saleListingsPer100Units: units ? round((figures.saleListings * 100) / units, 0.1) : null,
    };
  }).sort((a, b) => b.saleListings + b.rentListings - (a.saleListings + a.rentListings));
}

// One record per district for the whole market, and one for each segment: resale, and new and
// off-plan projects together.
export function districtRecords(listings, { removedByDistrict = {} } = {}) {
  const SEGMENTS = [['all', () => true], ['resale', (l) => l.segment === 'resale'], ['new & off plan', (l) => l.segment === 'new' || l.segment === 'off plan']];
  const rows = [];
  for (const [district, items] of groupBy(listings, (l) => l.district).entries()) {
    for (const [segment, keep] of SEGMENTS) {
      const part = items.filter(keep);
      if (!part.length) continue;
      rows.push({
        recordType: 'district',
        district,
        segment,
        ...(items[0].touristArea != null ? { touristArea: items[0].touristArea } : {}),
        city: mostCommon(part.map((l) => l.city)),
        projects: new Set(part.map((l) => l.projectKey).filter(Boolean)).size,
        ...summarize(part),
        removedSinceLastRun: segment === 'all' ? removedByDistrict[district] ?? 0 : null,
      });
    }
  }
  const order = { all: 0, resale: 1, 'new & off plan': 2 };
  const size = new Map(rows.filter((r) => r.segment === 'all').map((r) => [r.district, r.saleListings]));
  return rows.sort((a, b) => size.get(b.district) - size.get(a.district) || order[a.segment] - order[b.segment]);
}

// A developer's name the same way however agencies write it: "Sansiri PCL", "Sansiri Public Company
// Limited" and "SANSIRI" are one developer.
export const developerKey = (name) => String(name ?? '')
  .normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
  .replace(/&/g, ' and ')
  .replace(/\b(public company limited|company limited|co\.?,? ?ltd\.?|ltd\.?|pcl|plc|limited|inc\.?|corporation|corp\.?)(?=\W|$)/g, ' ')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// One record per developer from the project records: how many projects it has, how many are being
// built or were completed in the last two years, the years and districts, and its listings.
export function developerRecords(projects) {
  const rows = [];
  for (const [key, items] of groupBy(projects, (p) => developerKey(p.developer)).entries()) {
    const years = (segment) => [...new Set(items.filter((p) => !segment || p.segment === segment).map((p) => p.completedYear).filter(Number.isFinite))].sort((a, b) => a - b);
    const all = years();
    const districtCounts = new Map();
    for (const p of items) if (p.district) districtCounts.set(p.district, (districtCounts.get(p.district) ?? 0) + 1);
    rows.push({
      recordType: 'developer',
      developer: mostCommon(items.map((p) => p.developer)),
      developerKey: key,
      projects: items.length,
      projectsOffPlan: items.filter((p) => p.segment === 'off plan').length,
      projectsNew: items.filter((p) => p.segment === 'new').length,
      projectsResale: items.filter((p) => p.segment === 'resale').length,
      firstCompletedYear: all[0] ?? null,
      lastCompletedYear: all.at(-1) ?? null,
      offPlanCompletionYears: years('off plan'),
      districts: [...districtCounts.entries()].sort((a, b) => b[1] - a[1]).map(([d]) => d),
      saleListings: items.reduce((n, p) => n + (p.saleListings ?? 0), 0),
      rentListings: items.reduce((n, p) => n + (p.rentListings ?? 0), 0),
      medianSalePricePerSqm: round(median(items.map((p) => p.medianSalePricePerSqm)), 10),
      projectList: items
        .map((p) => ({ project: p.project, district: p.district, segment: p.segment, completedYear: p.completedYear, floors: p.floors, units: p.units, latitude: p.latitude, longitude: p.longitude }))
        .sort((a, b) => (b.completedYear ?? 0) - (a.completedYear ?? 0)),
    });
  }
  return rows.sort((a, b) => b.projectsOffPlan + b.projectsNew - (a.projectsOffPlan + a.projectsNew) || b.projects - a.projects);
}
