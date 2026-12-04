// Thai property market analyzer, stage 1: reads Dot Property searches (location × type × deal),
// adds the tourist district and the project's facts, compares each run with the earlier ones and
// saves listings, projects, districts and the listings that left the market.

import { Actor, log } from 'apify';

import { districtOf } from './areas.js';
import { COMMERCIAL_TYPES, MAX_RESULTS, PAGE_SIZE, commercialFacts, parseListPage, parseListingPage, searchUrl, towerOf } from './dotproperty.js';
import { applyHistory, dayNumber, keepAsSeen, loadHistory, rememberLots, saveHistory } from './history.js';
import { HttpError, createHttpClient, mapLimit } from './http.js';
import { belowMarket, ownershipOf } from './deals.js';
import { findLots, floorOf } from './match.js';
import { hashOfJpeg, loadPhotoHashes, savePhotoHashes, shortPhotoId, thumbnailForKey } from './photos.js';
import { applyPageChecks, keepChecks, pageCandidates, pageCheck, removedCheck } from './pages.js';
import { joinProjects } from './projects.js';
import { loadSearchState, saveSearchState } from './state.js';
import { withEstimatedStations } from './stations.js';
import { developerRecords, districtRecords, projectKey, projectRecords, projectSegment } from './stats.js';

await Actor.init();

const EXAMPLE_INPUT = { locations: ['chonburi/pattaya'], propertyTypes: ['condo'], transactions: ['sale', 'rent'], maxPagesPerSearch: 2 };
const raw = (await Actor.getInput()) ?? {};
const input = {
  locations: ['chonburi/pattaya'],
  propertyTypes: ['condo'],
  transactions: ['sale', 'rent'],
  maxPagesPerSearch: 0,
  includeProjectDetails: true,
  maxProjectDetailsPerRun: 600,
  maxRemovalChecksPerRun: 1500,
  maxFloorChecksPerRun: 3000,
  floorChecksFor: 'lots',
  maxPageChecksPerRun: 3000,
  lotsFor: ['sale'],
  maxNewPhotoHashesPerRun: 20000,
  projectDetailsMaxAgeDays: 90,
  saveListings: true,
  saveDescriptions: true,
  memoryName: 'thai-property-history',
  concurrency: 2,
  delayMs: 1000,
  ...(Object.keys(raw).length === 0 ? EXAMPLE_INPUT : raw),
};
const scrapedAt = new Date().toISOString();

// The run's time limit, set by Apify. Slow optional steps (checking missing listings, project
// details, photos) stop 20 minutes before it, so the results are always saved; what is left is
// done in the next run.
const timeoutAt = Date.parse(process.env.ACTOR_TIMEOUT_AT ?? process.env.APIFY_TIMEOUT_AT ?? '');
const RESERVE_MS = 20 * 60 * 1000;
const outOfTime = () => Number.isFinite(timeoutAt) && timeoutAt - Date.now() < RESERVE_MS;
let timeWarned = false;
const warnOutOfTime = (step) => {
  if (timeWarned) return;
  timeWarned = true;
  log.warning(`${step}: stopping early to save the results before the run's time limit; the rest is done in the next run.`);
};

let proxyConfiguration;
if (input.proxyConfiguration?.useApifyProxy || input.proxyConfiguration?.proxyUrls?.length) {
  proxyConfiguration = await Actor.createProxyConfiguration(input.proxyConfiguration).catch((error) => {
    log.warning(`The proxy is not available (${error.message}); going without it.`);
    return undefined;
  });
}
const http = createHttpClient({ proxyConfiguration, delayMs: input.delayMs });
const memory = await Actor.openKeyValueStore(input.memoryName);

const searches = input.locations.flatMap((location) => input.propertyTypes.flatMap((propertyType) =>
  input.transactions.map((transaction) => ({ location: location.trim().replace(/^\/+|\/+$/g, '').toLowerCase(), propertyType, transaction }))));

const summary = { searches: [], projects: 0, districts: 0, projectDetailsFetched: 0, removed: 0, http: http.stats, startedAt: scrapedAt };
// push(...items) passes every item as an argument and overflows the stack above ~100,000 items
// (Bangkok rent: 125,000 listings), so large lists are appended one by one.
const pushAll = (target, items) => { for (const item of items) target.push(item); };
const allListings = [];
const removedAll = [];

// Price ranges for searches above the result limit: start from typical cut points and halve any
// range that is still too big. Each range comes with its first page, which tells its size.
const CUTS = {
  sale: [0, 1500000, 2000000, 2500000, 3000000, 3500000, 4000000, 5000000, 6000000, 8000000, 10000000, 12000000, 15000000, 20000000, 30000000, 50000000],
  rent: [0, 8000, 10000, 12000, 15000, 18000, 22000, 28000, 35000, 50000, 80000, 120000],
};
const rangeLabel = ({ minPrice, maxPrice }) => `฿${(minPrice ?? 0).toLocaleString('en-US')}–${maxPrice != null ? `฿${maxPrice.toLocaleString('en-US')}` : 'up'}`;
async function priceSlices(search, label) {
  const cuts = CUTS[search.transaction];
  const queue = cuts.map((lo, i) => ({ minPrice: lo, maxPrice: cuts[i + 1] != null ? cuts[i + 1] - 1 : undefined }));
  const slices = [];
  while (queue.length) {
    const range = queue.shift();
    const first = parseListPage(await http.get(searchUrl({ ...search, ...range })));
    const { minPrice: lo, maxPrice: hi } = range;
    if ((first.total ?? 0) > MAX_RESULTS && (hi == null || hi - lo > 1000)) {
      const mid = hi == null ? Math.max(lo * 2, 1000000) : Math.round((lo + hi) / 2 / 1000) * 1000;
      queue.unshift({ minPrice: lo, maxPrice: mid - 1 }, { minPrice: mid, maxPrice: hi });
      continue;
    }
    if ((first.total ?? 0) > MAX_RESULTS) log.warning(`${label}, ${rangeLabel(range)}: ${first.total} listings at one price; only the first ${MAX_RESULTS} can be read.`);
    slices.push({ range, total: first.total, first });
  }
  log.info(`${label}: ${slices.length} price ranges.`);
  return slices;
}

// Missing from the list pages is not gone yet: a listing can move between pages while they are
// read. Its own page tells: not found, or no longer on offer, means it left the market; still on
// offer means the list pages missed it.
async function confirmGone(missing, seen, label) {
  const gone = [];
  const withLink = missing.filter((m) => m.url);
  const todo = withLink.slice(0, input.maxRemovalChecksPerRun);
  if (todo.length) await Actor.setStatusMessage(`${label}: checking ${todo.length} listings that are missing since the last run.`);
  await mapLimit(todo, input.concurrency, async (m) => {
    if (outOfTime()) {
      warnOutOfTime(label);
      keepAsSeen(seen, m.key, scrapedAt);
      return;
    }
    try {
      const page = parseListingPage(await http.get(m.url));
      if (page.available === false) gone.push({ ...m, status: page.availability === 'SoldOut' ? 'sold' : 'off market' });
      else keepAsSeen(seen, m.key, scrapedAt);
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 || error.status === 410)) gone.push({ ...m, status: 'page removed' });
      else keepAsSeen(seen, m.key, scrapedAt);
    }
  });
  // Beyond the cap: checked in the next run.
  for (const m of withLink.slice(todo.length)) keepAsSeen(seen, m.key, scrapedAt);
  log.info(`${label}: ${missing.length} listings missing since the last run, ${gone.length} confirmed gone${withLink.length > todo.length ? `, ${withLink.length - todo.length} left for the next run` : ''}.`);
  return gone;
}

const runStore = await Actor.openKeyValueStore();
// One search: its list pages, the history of what left the market, its row in the SUMMARY.
async function runSearch(search, index, { retry = false } = {}) {
  const label = `${search.propertyType} for ${search.transaction} in ${search.location}`;
  // After a migration: a search this run already finished is taken from the run's store.
  const resumed = retry ? null : await loadSearchState(runStore, index).catch(() => null);
  if (resumed) {
    summary.searches.push({ ...resumed.row, resumed: true });
    pushAll(allListings, resumed.listings);
    pushAll(removedAll, resumed.removed);
    log.info(`${label}: ${resumed.listings.length} listings taken from before the migration.`);
    return resumed.row;
  }
  const row = { search: label, url: searchUrl(search), reported: null, priceRanges: 1, pages: 0, listings: 0, complete: false, error: null };
  if (retry) row.retried = true;
  summary.searches.push(row);
  try {
    const first = parseListPage(await http.get(searchUrl(search)));
    row.reported = first.total;
    const byKey = new Map();
    const add = (listings) => { for (const l of listings) byKey.set(l.key, l); };
    // Searches above the site's result limit are read in price ranges below it.
    const slices = (first.total ?? 0) > MAX_RESULTS && !(input.maxPagesPerSearch > 0)
      ? await priceSlices(search, label)
      : [{ range: {}, total: first.total, first }];
    row.priceRanges = slices.length;
    let failedPages = 0;
    const pagesWanted = slices.reduce((sum, slice) => sum + Math.ceil((slice.total ?? 0) / PAGE_SIZE), 0);
    for (const slice of slices) {
      add(slice.first.listings);
      row.pages++;
      const pageCount = Math.ceil((slice.total ?? 0) / PAGE_SIZE);
      const pages = input.maxPagesPerSearch > 0 ? Math.min(pageCount, input.maxPagesPerSearch) : pageCount;
      if (pages < pageCount) failedPages += pageCount - pages;
      await mapLimit(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => i + 2), input.concurrency, async (page) => {
        try {
          add(parseListPage(await http.get(searchUrl({ ...search, ...slice.range, page }))).listings);
          row.pages++;
        } catch (error) {
          // A page past the end (listings left while we read) is not a failure: the 95% rule
          // below still decides whether the search is complete.
          if (!(error instanceof HttpError && error.status === 404)) failedPages++;
          log.warning(`${label}, ${rangeLabel(slice.range)}, page ${page}: ${error.message}`);
        }
        if (row.pages % 100 === 0) await Actor.setStatusMessage(`${label}: ${row.pages} of about ${pagesWanted} pages, ${byKey.size} listings.`);
      });
    }
    // A search is complete when every page of every range was read and we have at least 95% of
    // what the site reports (listings move between pages while we read).
    row.complete = failedPages === 0 && byKey.size >= 0.95 * (first.total ?? 0);
    const listings = [...byKey.values()].map((l) => {
      const projectName = l.project && !/^(n\/a|untitled)$/i.test(l.project) ? l.project : null;
      return { recordType: 'listing', source: 'dotproperty', transaction: search.transaction, propertyType: search.propertyType, location: search.location, ...l, project: projectName, projectKey: projectName ? projectKey(projectName) : null, ...districtOf(l), ownership: ownershipOf(l.title, l.descriptionStart), priceUnit: search.transaction === 'rent' ? 'month' : 'total', ...(COMMERCIAL_TYPES.has(search.propertyType) ? commercialFacts(l.title) : {}), scrapedAt };
    });
    row.listings = listings.length;

    const before = await loadHistory(memory, search);
    const { seen, missing } = applyHistory(listings, before, scrapedAt);
    if (row.complete) {
      // Only a complete read can tell what is missing; each missing listing is confirmed on its page.
      const gone = await confirmGone(missing, seen, label);
      row.missing = missing.length;
      row.leftMarket = gone.length;
      for (const r of gone) removedAll.push({ ...r, transaction: search.transaction, propertyType: search.propertyType, location: search.location });
      await saveHistory(memory, search, seen);
    } else {
      // A partial read must not forget what it did not see.
      await saveHistory(memory, search, { ...before, ...Object.fromEntries(Object.entries(seen).filter(([k]) => byKey.has(k))) });
    }
    pushAll(allListings, listings);
    const removedHere = removedAll.filter((r) => r.transaction === search.transaction && r.propertyType === search.propertyType && r.location === search.location);
    await saveSearchState(runStore, index, { row, listings, removed: removedHere }).catch((error) => log.warning(`Could not save the progress of ${label}: ${error.message}`));
    log.info(`${label}: ${listings.length} listings from ${row.pages} pages (the site reports ${row.reported})${row.complete ? '' : ', partial'}.`);
  } catch (error) {
    row.error = error.message;
    log.error(`${label}: ${error.message}`);
  }
  return row;
}

// A search the site refused (HTTP 403 or 429 on its first page, after the client's own retries)
// is tried once more at the end of the run, after a pause, instead of being left empty.
const REFUSED_RETRY_PAUSE_MS = 10 * 60 * 1000;
const refused = [];
for (const [index, search] of searches.entries()) {
  const row = await runSearch(search, index);
  if (row.error && row.pages === 0 && /HTTP (403|429)\b/.test(row.error)) refused.push({ index, search, row });
}
if (refused.length && !outOfTime()) {
  log.info(`${refused.length} search(es) refused by the site; trying again in ${REFUSED_RETRY_PAUSE_MS / 60000} minutes.`);
  await Actor.setStatusMessage(`Waiting ${REFUSED_RETRY_PAUSE_MS / 60000} minutes before retrying ${refused.length} refused search(es).`);
  await new Promise((resolve) => setTimeout(resolve, REFUSED_RETRY_PAUSE_MS));
  for (const { index, search, row } of refused) {
    if (outOfTime()) break;
    summary.searches.splice(summary.searches.indexOf(row), 1);
    await runSearch(search, index, { retry: true });
  }
}

// Project facts from one listing page per project, kept for 90 days.
const details = (await memory.getValue('projects')) ?? {};
if (input.includeProjectDetails) {
  const maxAge = input.projectDetailsMaxAgeDays * 24 * 60 * 60 * 1000;
  const sample = new Map();
  for (const l of allListings) {
    if (!l.projectKey) continue;
    const cached = details[l.projectKey];
    if (cached && Date.now() - Date.parse(cached.fetchedAt) < maxAge) continue;
    if (!sample.has(l.projectKey) || (l.transaction === 'sale' && sample.get(l.projectKey).transaction !== 'sale')) sample.set(l.projectKey, l);
  }
  // Projects with the most listings first, so that capped runs cover the market that matters.
  const counts = new Map();
  for (const l of allListings) if (l.projectKey) counts.set(l.projectKey, (counts.get(l.projectKey) ?? 0) + 1);
  const todo = [...sample.values()].sort((a, b) => counts.get(b.projectKey) - counts.get(a.projectKey)).slice(0, input.maxProjectDetailsPerRun);
  if (todo.length) await Actor.setStatusMessage(`Reading the details of ${todo.length} projects.`);
  await mapLimit(todo, input.concurrency, async (l) => {
    if (outOfTime()) return warnOutOfTime('Project details');
    try {
      const page = parseListingPage(await http.get(l.url));
      details[l.projectKey] = { ...page.project, yearBuilt: page.yearBuilt ?? page.project.completedYear ?? null, fetchedAt: new Date().toISOString() };
      summary.projectDetailsFetched++;
      if (summary.projectDetailsFetched % 50 === 0) await memory.setValue('projects', details);
    } catch (error) {
      log.warning(`Project ${l.project}: ${error.message}`);
    }
  });
  await memory.setValue('projects', details);
  if (sample.size > todo.length) log.info(`${sample.size - todo.length} projects are left for the next runs (at most ${input.maxProjectDetailsPerRun} per run).`);
}

// One building under several project records (and listings under none): joined before any figure.
const joined = joinProjects(allListings, { details, relocate: (l) => Object.assign(l, districtOf(l)) });
summary.projectRecordsJoined = Object.keys(joined.aliases).length;
summary.listingsGivenProjectFromTitle = joined.assigned;
for (const [alias, to] of Object.entries(joined.aliases)) log.info(`Project records joined: "${alias}" is the same building as "${to}".`);
for (const r of removedAll) if (joined.aliases[r.projectKey]) r.projectKey = joined.aliases[r.projectKey];

// Bangkok: the nearest BTS/MRT station, from the listing page or estimated from nearby projects.
const stationInfo = withEstimatedStations(details, allListings);
const shownDetails = stationInfo.details;
if (stationInfo.stations > 0) summary.stations = { known: stationInfo.stations, projectsEstimated: stationInfo.estimated };

for (const l of allListings) {
  const info = shownDetails[l.projectKey] ?? {};
  l.developer = info.developer ?? null;
  l.completedYear = info.completedYear ?? info.yearBuilt ?? null;
  l.nearestLandmark = info.nearestLandmark ?? null;
  l.nearestLandmarkKm = info.nearestLandmarkKm ?? null;
  l.nearestStation = info.nearestStation ?? null;
  l.nearestStationLine = info.nearestStationLine ?? null;
  l.nearestStationKm = info.nearestStationKm ?? null;
  l.nearestStationSource = info.nearestStationSource ?? null;
  l.segment = projectSegment(info);
}

const removedByProject = {};
const removedByDistrict = {};
for (const r of removedAll) {
  if (r.projectKey) removedByProject[r.projectKey] = (removedByProject[r.projectKey] ?? 0) + 1;
  if (r.district) removedByDistrict[r.district] = (removedByDistrict[r.district] ?? 0) + 1;
}
const projects = projectRecords(allListings, { details: shownDetails, removed: removedByProject }).map((p) => ({ ...p, scrapedAt }));
const districts = districtRecords(allListings, { removedByDistrict }).map((d) => ({ ...d, scrapedAt }));
summary.projects = projects.length;

// Visual hashes of the first photos of listings that may repeat a unit (another listing in the
// project with the same bedrooms and size within 1 m²). Kept between runs; new ones are read up to
// a cap per run, largest projects first.
const photoHashes = await loadPhotoHashes(memory);
const lotTransactions = input.transactions.filter((t) => input.lotsFor.includes(t));
const candidates = [];
for (const transaction of lotTransactions) {
  const groups = new Map();
  for (const l of allListings) {
    // New and off-plan projects get no lots (their units share show-unit photos), so no photo work.
    if (l.transaction !== transaction || !l.projectKey || !l.sizeSqm || !l.photoKeys?.length || ['new', 'off plan'].includes(l.segment)) continue;
    const k = `${l.projectKey}|${l.bedrooms}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(l);
  }
  for (const items of groups.values()) {
    items.sort((a, b) => a.sizeSqm - b.sizeSqm);
    items.forEach((l, i) => {
      if ((i > 0 && l.sizeSqm - items[i - 1].sizeSqm <= 1) || (i < items.length - 1 && items[i + 1].sizeSqm - l.sizeSqm <= 1)) candidates.push(l);
    });
  }
}
const perProject = new Map();
for (const l of candidates) perProject.set(l.projectKey, (perProject.get(l.projectKey) ?? 0) + 1);
candidates.sort((a, b) => perProject.get(b.projectKey) - perProject.get(a.projectKey));
const wanted = [...new Set(candidates.flatMap((l) => l.photoKeys.slice(0, 4)))].filter((key) => !photoHashes.has(shortPhotoId(key)));
const todoPhotos = wanted.slice(0, input.maxNewPhotoHashesPerRun);
summary.photoHashes = { known: photoHashes.size, new: 0, failed: 0, leftForNextRuns: wanted.length - todoPhotos.length };
if (todoPhotos.length) {
  const images = createHttpClient({ proxyConfiguration, delayMs: 400, maxRetries: 3, timeoutMs: 30000 });
  await Actor.setStatusMessage(`Comparing photos: ${todoPhotos.length} new photos of ${candidates.length} listings that may repeat a unit.`);
  // Keep what is done if the run is moved to another server.
  Actor.on('migrating', () => savePhotoHashes(memory, photoHashes));
  Actor.on('aborting', () => savePhotoHashes(memory, photoHashes));
  await mapLimit(todoPhotos, 2, async (key) => {
    if (outOfTime()) {
      warnOutOfTime('Comparing photos');
      summary.photoHashes.leftForNextRuns++;
      return;
    }
    try {
      photoHashes.set(shortPhotoId(key), hashOfJpeg(await images.get(thumbnailForKey(key), { binary: true })));
      summary.photoHashes.new++;
    } catch {
      summary.photoHashes.failed++;
    }
    if (summary.photoHashes.new % 2000 === 0 && summary.photoHashes.new) {
      await savePhotoHashes(memory, photoHashes);
      await Actor.setStatusMessage(`Comparing photos: ${summary.photoHashes.new} of ${todoPhotos.length}.`);
    }
  });
  await savePhotoHashes(memory, photoHashes);
  summary.http.images = images.stats;
}

// Lots: the same unit listed by several advertisers, per deal type.
function findAllLots() {
  const found = [];
  for (const transaction of lotTransactions) {
    const projectMedians = Object.fromEntries(projects.map((p) => [p.projectKey, transaction === 'sale' ? p.medianSalePricePerSqm : p.medianRentPerSqm]));
    const result = findLots(allListings.filter((l) => l.transaction === transaction && !l.offMarket), { projectMedians, photoHashes });
    for (const l of allListings) if (l.transaction === transaction) l.lotId = result.lotOf.get(l.key) ?? null;
    pushAll(found, result.lots.map((lot) => ({ ...lot, scrapedAt })));
  }
  return found;
}

// Floors from the full description of listings in lots: the list pages show only its start, and
// neighbouring units furnished alike share photos. Each listing's page is read once; the floor
// (or null when the description names none) is kept in the memory.
const unitFloors = (await memory.getValue('unit-floors')) ?? {};
// The building of a complex each read page names ("Building A", "Tower 2"); a key here means the
// listing's page was read for it (null: the page names none).
const unitTowers = (await memory.getValue('unit-towers')) ?? {};
const towerFromList = (l) => towerOf(l.title, l.descriptionStart);
// Each page read also tells when the agency last updated the listing and whether it is still for
// sale (see pages.js); the answers are kept for a week.
const pageChecks = (await memory.getValue('page-checks')) ?? {};
const today = dayNumber(scrapedAt);
applyPageChecks(allListings, pageChecks, today);
const applyFloors = () => { for (const l of allListings) if (unitFloors[l.key] != null) l.unitFloor = unitFloors[l.key]; };
applyFloors();
let lots = findAllLots();
// "lots": units listed more than once (to tell neighbours apart). "condos": every condo listing
// whose floor or building is not known yet, for a map of floors on offer; lots still go first.
const wantsFloor = (l) => (input.floorChecksFor === 'condos'
  ? l.propertyType === 'condo' && !(l.key in unitTowers) && (floorOf(l) == null || towerFromList(l) == null)
  : l.lotId && !(l.key in unitFloors) && floorOf(l) == null);
const floorTodo = [...new Map(allListings.filter(wantsFloor).map((l) => [l.key, l])).values()];
// Listings of the biggest lots first: they gain the most from a floor. Then the buildings with the
// most listings, so the floor map fills building by building, the busiest first.
const lotSize = new Map(lots.map((lot) => [lot.lotId, lot.listings]));
const projectSize = new Map();
for (const l of allListings) if (l.projectKey) projectSize.set(l.projectKey, (projectSize.get(l.projectKey) ?? 0) + 1);
floorTodo.sort((a, b) => (lotSize.get(b.lotId) ?? 0) - (lotSize.get(a.lotId) ?? 0)
  || (projectSize.get(b.projectKey) ?? 0) - (projectSize.get(a.projectKey) ?? 0)
  || String(a.projectKey ?? '').localeCompare(String(b.projectKey ?? '')));
const floorChecks = floorTodo.slice(0, input.maxFloorChecksPerRun);
summary.floors = { checked: 0, found: 0, failed: 0, leftForNextRuns: floorTodo.length - floorChecks.length };
if (floorChecks.length) {
  await Actor.setStatusMessage(`Reading the floor of ${floorChecks.length} listings in units listed more than once.`);
  await mapLimit(floorChecks, input.concurrency, async (l) => {
    if (outOfTime()) {
      warnOutOfTime('Floors');
      summary.floors.leftForNextRuns++;
      return;
    }
    try {
      const page = parseListingPage(await http.get(l.url));
      unitFloors[l.key] = page.unitFloor ?? null;
      unitTowers[l.key] = towerOf(page.description) ?? null;
      pageChecks[l.key] = pageCheck(today, page);
      summary.floors.checked++;
      if (page.unitFloor != null) summary.floors.found++;
    } catch (error) {
      summary.floors.failed++;
      // A removed page will not tell: remember that, so it is not asked again.
      if (error instanceof HttpError && (error.status === 404 || error.status === 410)) {
        unitFloors[l.key] = null;
        unitTowers[l.key] = null;
        pageChecks[l.key] = removedCheck(today);
      }
    }
    if (summary.floors.checked % 200 === 0 && summary.floors.checked) {
      await memory.setValue('unit-floors', unitFloors);
      await memory.setValue('unit-towers', unitTowers);
    }
  });
  if (summary.floors.found) {
    applyFloors();
    lots = findAllLots();
  }
}

// Pages of the listings that matter: below market first, then units at several agencies. Their
// update date makes the freshness right, and listings the site no longer offers are left out.
{
  const candidates = belowMarket(allListings.filter((l) => !l.offMarket), { projects: Object.fromEntries(projects.map((p) => [p.projectKey, p])) });
  const todo = pageCandidates({ deals: candidates, lots, listings: allListings, checks: pageChecks, today });
  const checks = todo.slice(0, input.maxPageChecksPerRun);
  summary.pageChecks = { checked: 0, forSale: 0, notForSale: 0, pageRemoved: 0, failed: 0, leftForNextRuns: todo.length - checks.length };
  if (checks.length) {
    await Actor.setStatusMessage(`Checking ${checks.length} listing pages: update date and whether still for sale.`);
    await mapLimit(checks, input.concurrency, async (l) => {
      if (outOfTime()) {
        warnOutOfTime('Listing pages');
        summary.pageChecks.leftForNextRuns++;
        return;
      }
      try {
        const page = parseListingPage(await http.get(l.url));
        pageChecks[l.key] = pageCheck(today, page);
        if (l.lotId && !(l.key in unitFloors)) unitFloors[l.key] = page.unitFloor ?? null;
        if (!(l.key in unitTowers)) unitTowers[l.key] = towerOf(page.description) ?? null;
        summary.pageChecks.checked++;
        if (page.available === false) summary.pageChecks.notForSale++;
        else summary.pageChecks.forSale++;
      } catch (error) {
        if (error instanceof HttpError && (error.status === 404 || error.status === 410)) {
          pageChecks[l.key] = removedCheck(today);
          summary.pageChecks.pageRemoved++;
        } else summary.pageChecks.failed++;
      }
      if ((summary.pageChecks.checked + summary.pageChecks.pageRemoved) % 200 === 0) await memory.setValue('page-checks', keepChecks(pageChecks, allListings));
    });
  }
  applyPageChecks(allListings, pageChecks, today);
  applyFloors();
  lots = findAllLots();
  await memory.setValue('page-checks', keepChecks(pageChecks, allListings));
}

// Only listings still on the market are kept.
const current = new Set(allListings.map((l) => l.key));
await memory.setValue('unit-floors', Object.fromEntries(Object.entries(unitFloors).filter(([key]) => current.has(key))));
await memory.setValue('unit-towers', Object.fromEntries(Object.entries(unitTowers).filter(([key]) => current.has(key))));
const duplicates = new Map();
for (const lot of lots) {
  if (lot.transaction !== 'sale') continue;
  duplicates.set(lot.projectKey, (duplicates.get(lot.projectKey) ?? 0) + lot.listings - 1);
}
for (const p of projects) {
  p.duplicateSaleListings = duplicates.get(p.projectKey) ?? 0;
  p.uniqueSaleUnits = p.saleListings - p.duplicateSaleListings;
}
summary.lots = lots.length;

// Units that lost a listing since the last run: an agency took its listing down (the unit may be
// sold) while others still offer it. Listings are linked to last run's lots through the history.
const membersOf = new Map();
for (const l of allListings) if (l.lotId) membersOf.set(l.lotId, [...(membersOf.get(l.lotId) ?? []), l]);
const removedByLot = new Map();
for (const r of removedAll) if (r.lotId) removedByLot.set(r.lotId, [...(removedByLot.get(r.lotId) ?? []), r]);
for (const lot of lots) {
  const before = new Set((membersOf.get(lot.lotId) ?? []).map((l) => l.previousLotId).filter(Boolean));
  const gone = [...before].flatMap((id) => removedByLot.get(id) ?? []);
  lot.offersRemoved = gone.length;
  lot.lastOfferRemovedAt = gone.map((r) => r.lastSeenAt).sort().at(-1) ?? null;
  for (const r of gone) r.unitStillListedBy = lot.listings;
}
summary.lotsWithRemovedOffers = lots.filter((lot) => lot.offersRemoved > 0).length;
for (const search of searches) {
  const mine = allListings.filter((l) => l.transaction === search.transaction && l.propertyType === search.propertyType && l.location === search.location);
  if (!mine.length) continue;
  await saveHistory(memory, search, rememberLots(await loadHistory(memory, search), mine)).catch((error) => log.warning(`Could not remember the lots: ${error.message}`));
}

// Quota counts per project, and listings below similar units of their project.
const quota = new Map();
for (const l of allListings) {
  if (l.transaction !== 'sale' || !l.projectKey || !l.ownership) continue;
  if (!quota.has(l.projectKey)) quota.set(l.projectKey, { thai: 0, foreign: 0 });
  if (l.ownership === 'thai quota') quota.get(l.projectKey).thai++;
  if (l.ownership === 'foreign quota') quota.get(l.projectKey).foreign++;
}
for (const p of projects) {
  p.thaiQuotaSaleListings = quota.get(p.projectKey)?.thai ?? 0;
  p.foreignQuotaSaleListings = quota.get(p.projectKey)?.foreign ?? 0;
}
const deals = belowMarket(allListings.filter((l) => !l.offMarket), { projects: Object.fromEntries(projects.map((p) => [p.projectKey, p])) }).map((d) => ({ ...d, scrapedAt }));
summary.belowMarket = deals.length;
summary.belowMarketThaiQuota = deals.filter((d) => d.ownership === 'thai quota').length;
summary.listingsInLots = lots.reduce((sum, lot) => sum + lot.listings, 0);
summary.districts = districts.length;
const developers = developerRecords(projects).map((d) => ({ ...d, scrapedAt }));
summary.developers = developers.length;
summary.removed = removedAll.length;

// Projects go to the default dataset; districts, listings and the listings that left the market
// to their own datasets, each with its own table.
const push = async (dataset, records) => {
  for (let i = 0; i < records.length; i += 500) await dataset.pushData(records.slice(i, i + 500));
};
await push(await Actor.openDataset(), projects);
await push(await Actor.openDataset({ alias: 'districts' }), districts);
await push(await Actor.openDataset({ alias: 'developers' }), developers);
await push(await Actor.openDataset({ alias: 'lots' }), lots);
await push(await Actor.openDataset({ alias: 'belowMarket' }), deals);
await push(await Actor.openDataset({ alias: 'removed' }), removedAll.map((r) => ({ recordType: 'removed', ...r, scrapedAt })));
if (input.saveListings) await push(await Actor.openDataset({ alias: 'listings' }), allListings.map(({ photoUrls, photoKeys, previousLotId, offMarket, ...l }) => {
  const row = { ...l, floor: floorOf(l) ?? null, tower: unitTowers[l.key] ?? towerFromList(l) };
  // Advertisers write phone numbers and LINE ids into descriptions: left out on request.
  if (!input.saveDescriptions) delete row.descriptionStart;
  return row;
}));

summary.stoppedEarlyForTimeLimit = timeWarned;
summary.finishedAt = new Date().toISOString();
await Actor.setValue('SUMMARY', summary);
const listingsTotal = allListings.length;
const failed = summary.searches.filter((s) => s.error).length;
const message = `Saved ${listingsTotal} listings, ${projects.length} projects, ${districts.length} districts and ${lots.length} units listed more than once`
  + `${removedAll.length ? `; ${removedAll.length} listings left the market since the last run` : ''}`
  + `${failed ? `; ${failed} of ${searches.length} searches failed` : ''}.`;
if (listingsTotal === 0 && failed) await Actor.fail(message);
else await Actor.exit(message);
