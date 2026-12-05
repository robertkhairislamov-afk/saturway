// One unit, many listings: agencies list the same apartment with the owner's photos, at different
// prices. Listings are joined into a "lot" when they are in the same project, have the same
// bedrooms, nearly the same size and share a photo that is not a marketing render. A photo is the
// same when it is the same file or, with visual hashes, nearly the same picture.

import { descriptionFacts } from './dotproperty.js';
import { freshnessOf } from './history.js';
import { cdnPhotoPath, hammingDistance, shortPhotoId } from './photos.js';

// A photo in this many listings of a project, or in listings of different layouts, is a render or
// a photo of the common areas: it says nothing about which unit it is.
const SHARED_PHOTO_LISTINGS = 5;
const SIZE_TOLERANCE_SQM = 1;
const SAME_BATCH_MINUTES = 15;
// Bits two hashes of the same picture may differ in (re-saved, watermarked, resized).
export const SAME_PICTURE_BITS = 6;
// Only the first photos count: they show the unit itself; building, pool and view photos come
// later and are shared by many units.
const HASHED_PHOTOS = 4;
// Prices of one unit rarely differ this much between advertisers; beyond it, the listings are
// different units that share show-unit or building photos (checked by eye on the widest gaps).
const MAX_PRICE_RATIO = { strong: 1.6, single: 1.4 };
// New and off-plan projects show the same show-unit photos for many different units.
const SEGMENTS_WITHOUT_LOTS = new Set(['new', 'off plan']);

// The file's fingerprint: the sha256 at the end of the image key.
export const photoId = (key) => (cdnPhotoPath(key) ?? String(key ?? '').split('/').pop()).replace(/\.\w+$/, '') || null;

// "PropertyScout ID …", "FazWaz Ref …", "--- Pattaya Realty ---": the advertiser's signature at the
// start of the description, when there is one.
export function agencyHint(description) {
  const text = String(description ?? '').trim();
  const signed = text.match(/^-{2,}\s*([^-\n]{3,40}?)\s*-{2,}/) ?? text.match(/^([A-Z][\w&.'’ -]{1,40}?)\s+(?:ID|Ref(?:erence)?|Code)\b/);
  return signed ? signed[1].trim() : null;
}

const minutesApart = (a, b) => (a && b ? Math.abs(Date.parse(a) - Date.parse(b)) / 60000 : Infinity);

// Two listings of one advertiser posted together at different prices are different units of the
// same stock (a developer or an agency listing a building), even when they share photos.
function sameBatchDifferentUnits(a, b) {
  const sameStart = a.descriptionStart && a.descriptionStart === b.descriptionStart;
  const together = minutesApart(a.verifiedAt ?? a.postedAt, b.verifiedAt ?? b.postedAt) <= SAME_BATCH_MINUTES;
  return sameStart && together && a.price !== b.price;
}

// A listing reference with letters and digits: "#RT04897", "Listing code: RT04900", "Ref: AB-123".
const refCode = (text) => {
  const m = String(text ?? '').match(/(?:#|listing code:?\s*#?|ref(?:erence)?(?:\s*no\.?)?:?\s*#?)\s*([A-Z]{1,4})[- ]?(\d{3,7})\b/i);
  return m ? { prefix: m[1].toUpperCase(), code: `${m[1].toUpperCase()}${m[2]}` } : null;
};

// The unit's floor: from the full description when its page was read (unitFloor), else from the
// start of the description on the list page.
const startFloors = new WeakMap();
export function floorOf(l) {
  if (l.unitFloor != null) return l.unitFloor;
  if (!startFloors.has(l)) startFloors.set(l, descriptionFacts(l.descriptionStart).unitFloor);
  return startFloors.get(l);
}

// Facts in the descriptions that rule out one unit: different floors, or two different references
// of one advertiser's numbering (the same prefix).
function differentUnits(a, b) {
  const fa = floorOf(a);
  const fb = floorOf(b);
  if (fa != null && fb != null && fa !== fb) return true;
  const ra = refCode(a.descriptionStart);
  const rb = refCode(b.descriptionStart);
  return Boolean(ra && rb && ra.prefix === rb.prefix && ra.code !== rb.code);
}

const median = (values) => {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// The photos of each listing of a project as IDs: a visual cluster for hashed photos (pictures
// within a few bits of each other are one), the file for the others. A file that is hashed in one
// listing is the same cluster in every listing, so a render reused as the same file in other
// layouts (which are not hashed) still counts as shared by them.
function photoIdentities(items, photoHashes) {
  const reps = [];
  const clusterOfFile = new Map();
  for (const l of items) for (const key of l.photoKeys.slice(0, HASHED_PHOTOS)) {
    const hash = photoHashes.get(shortPhotoId(key));
    if (!hash) continue;
    let cluster = reps.find((r) => hammingDistance(r.hash, hash) <= SAME_PICTURE_BITS);
    if (!cluster) {
      cluster = { hash, id: `v:${reps.length}` };
      reps.push(cluster);
    }
    const id = photoId(key);
    if (id) clusterOfFile.set(id, cluster.id);
  }
  const out = new Map();
  for (const l of items) {
    const ids = new Set();
    for (const key of l.photoKeys.slice(0, HASHED_PHOTOS)) {
      const id = photoId(key);
      if (id && clusterOfFile.has(id)) ids.add(clusterOfFile.get(id));
      else if (id) ids.add(`f:${id}`);
    }
    out.set(l.key, ids);
  }
  return out;
}

// Two listings that may be the same unit: same bedrooms, size within 1 m², and nothing in their
// descriptions or posting that says otherwise.
function compatible(a, b) {
  if (a.bedrooms !== b.bedrooms) return false;
  if (a.sizeSqm != null && b.sizeSqm != null && Math.abs(a.sizeSqm - b.sizeSqm) > SIZE_TOLERANCE_SQM) return false;
  return !sameBatchDifferentUnits(a, b) && !differentUnits(a, b);
}

// Groups listings of one deal type (sale or rent) into lots. Returns the lots with two or more
// listings, and for every listing in them its lot ID.
export function findLots(listings, { projectMedians = {}, photoHashes = new Map() } = {}) {
  const byProject = new Map();
  for (const l of listings) {
    if (!l.projectKey || !l.photoKeys?.length || SEGMENTS_WITHOUT_LOTS.has(l.segment)) continue;
    if (!byProject.has(l.projectKey)) byProject.set(l.projectKey, []);
    byProject.get(l.projectKey).push(l);
  }
  const edges = [];
  for (const items of byProject.values()) {
    if (items.length < 2) continue;
    // Which listings use each photo, and whether it is shared too widely to count.
    const ids = photoIdentities(items, photoHashes);
    const users = new Map();
    for (const l of items) for (const id of ids.get(l.key)) {
      if (!users.has(id)) users.set(id, []);
      users.get(id).push(l);
    }
    const pairs = new Map();
    for (const [id, ls] of users) {
      if (ls.length < 2) continue;
      const layouts = new Set(ls.map((l) => `${l.bedrooms}|${Math.round(l.sizeSqm ?? 0)}`));
      const sizes = ls.map((l) => l.sizeSqm).filter(Number.isFinite);
      const spread = sizes.length ? Math.max(...sizes) - Math.min(...sizes) : 0;
      if (ls.length >= SHARED_PHOTO_LISTINGS || (layouts.size > 1 && (new Set(ls.map((l) => l.bedrooms)).size > 1 || spread > SIZE_TOLERANCE_SQM))) continue;
      for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) {
        const [a, b] = [ls[i], ls[j]].sort((x, y) => (x.key < y.key ? -1 : 1));
        const k = `${a.key}|${b.key}`;
        if (!pairs.has(k)) pairs.set(k, { a, b, photos: new Set() });
        pairs.get(k).photos.add(id);
      }
    }
    for (const { a, b, photos } of pairs.values()) {
      if (!compatible(a, b)) continue;
      const ratio = Math.max(a.price, b.price) / Math.min(a.price, b.price);
      if (!(ratio <= (photos.size >= 2 ? MAX_PRICE_RATIO.strong : MAX_PRICE_RATIO.single))) continue;
      edges.push({ a, b, photos: photos.size, ratio });
    }
  }
  // Strongest evidence first. Two groups join only when every pair across them may be the same
  // unit and the joined prices stay within the limit: a chain of look-alike photos (A like B, B
  // like C) does not make A and C one unit when C is on another floor or at another price.
  edges.sort((x, y) => y.photos - x.photos || x.ratio - y.ratio);
  const groupOf = new Map();
  const evidence = new Map();
  for (const { a, b, photos } of edges) {
    const ga = groupOf.get(a.key) ?? [a];
    const gb = groupOf.get(b.key) ?? [b];
    if (ga !== gb) {
      const merged = [...ga, ...gb];
      const prices = merged.map((l) => l.price);
      if (!(Math.max(...prices) / Math.min(...prices) <= (photos >= 2 ? MAX_PRICE_RATIO.strong : MAX_PRICE_RATIO.single))) continue;
      if (ga.some((x) => gb.some((y) => !compatible(x, y)))) continue;
      for (const l of merged) groupOf.set(l.key, merged);
    }
    evidence.set(`${a.key}|${b.key}`, photos);
  }
  const groups = new Map();
  for (const items of new Set(groupOf.values())) groups.set(items[0].key, items);
  const lotOf = new Map();
  const lots = [];
  for (const items of groups.values()) {
    if (items.length < 2) continue;
    items.sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));
    const lotId = items.map((l) => l.key).sort()[0];
    const prices = items.map((l) => l.price).filter(Number.isFinite);
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const size = median(items.map((l) => l.sizeSqm));
    const shared = Math.max(0, ...items.flatMap((a) => items.map((b) => evidence.get(`${a.key}|${b.key}`) ?? 0)));
    const projectPsm = projectMedians[items[0].projectKey];
    for (const l of items) lotOf.set(l.key, lotId);
    // On the market since its first listing; fresh while some agency posted it or changed its
    // price lately. Old listings only may mean the unit is sold and nobody took it down.
    const firstSeen = items.map((l) => l.firstSeenAt ?? l.postedAt?.slice(0, 10)).filter(Boolean).sort()[0] ?? null;
    const lastActivity = items.map((l) => l.lastActivityAt ?? l.postedAt?.slice(0, 10)).filter(Boolean).sort().at(-1) ?? null;
    const sinceActivity = items.map((l) => l.daysSinceActivity).filter(Number.isFinite);
    lots.push({
      recordType: 'lot',
      lotId,
      transaction: items[0].transaction,
      project: items[0].project,
      projectKey: items[0].projectKey,
      district: items[0].district,
      nearestStation: items[0].nearestStation ?? null,
      nearestStationKm: items[0].nearestStationKm ?? null,
      bedrooms: items[0].bedrooms,
      floor: items.map(floorOf).find((f) => f != null) ?? null,
      sizeSqm: size != null ? Math.round(size * 100) / 100 : null,
      listings: items.length,
      advertisers: new Set(items.map((l) => agencyHint(l.descriptionStart) ?? l.key)).size,
      minPrice: min,
      maxPrice: max,
      priceSpreadPercent: min > 0 ? Math.round(((max - min) / min) * 1000) / 10 : null,
      minPricePerSqm: size ? Math.round(min / size) : null,
      // Below zero: the cheapest offer of this unit asks less per m² than the project's typical listing.
      vsProjectMedianPercent: size && projectPsm ? Math.round(((min / size - projectPsm) / projectPsm) * 1000) / 10 : null,
      cheapestUrl: items[0].url,
      sharedPhotos: shared,
      // High: two or more shared photos; medium: one, which can also be a render used by two listings.
      confidence: shared >= 2 ? 'high' : 'medium',
      onMarketSince: firstSeen,
      lastActivityAt: lastActivity,
      daysSinceActivity: sinceActivity.length ? Math.min(...sinceActivity) : null,
      freshness: freshnessOf(sinceActivity.length ? Math.min(...sinceActivity) : null),
      offers: items.map((l) => ({ url: l.url, price: l.price, agency: agencyHint(l.descriptionStart), postedAt: l.postedAt, daysListed: l.daysListed ?? null, lastActivityAt: l.lastActivityAt ?? null })),
    });
  }
  lots.sort((a, b) => b.listings - a.listings || (b.priceSpreadPercent ?? 0) - (a.priceSpreadPercent ?? 0));
  return { lots, lotOf };
}
