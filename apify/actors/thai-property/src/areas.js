// Tourist districts of Pattaya from coordinates. Dot Property gives the administrative subdistrict,
// and most of Pattaya is "Nong Prue" or "Na Kluea", which says little to a buyer. The bands below
// follow the coast from north to south; Sukhumvit Road separates the beach side from East Pattaya.
// The borders are approximate (about 200 m), so a building on a border can land in its neighbour.

// Sukhumvit Road as [latitude, longitude] points from north to south.
const SUKHUMVIT = [
  [12.990, 100.905], [12.950, 100.902], [12.920, 100.903], [12.890, 100.908],
  [12.860, 100.918], [12.820, 100.930], [12.760, 100.940], [12.700, 100.950],
];

function sukhumvitLongitude(lat) {
  if (lat >= SUKHUMVIT[0][0]) return SUKHUMVIT[0][1];
  for (let i = 1; i < SUKHUMVIT.length; i++) {
    const [lat1, lng1] = SUKHUMVIT[i - 1];
    const [lat2, lng2] = SUKHUMVIT[i];
    if (lat >= lat2) return lng1 + ((lat - lat1) / (lat2 - lat1)) * (lng2 - lng1);
  }
  return SUKHUMVIT[SUKHUMVIT.length - 1][1];
}

// From north to south: the district starts at this latitude and runs south to the next one.
// Pratumnak Hill reaches further north on the coast (west of Thappraya and Pratumnak roads) than
// South Pattaya's streets do inland.
const PRATUMNAK_COAST_LNG = 100.873;

export const PATTAYA_DISTRICTS = [
  'Naklua & Wongamat', 'North Pattaya', 'Central Pattaya', 'South Pattaya', 'Pratumnak',
  'Jomtien', 'Na Jomtien', 'Bang Saray', 'East Pattaya',
];

// Pattaya and its surroundings: from Bang Lamung in the north to Sattahip's border in the south.
const inPattaya = (lat, lng) => lat > 12.68 && lat < 13.03 && lng > 100.84 && lng < 101.05;

export function pattayaDistrict(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inPattaya(lat, lng)) return null;
  if (lng > sukhumvitLongitude(lat)) return 'East Pattaya';
  if (lat >= 12.952) return 'Naklua & Wongamat';
  if (lat >= 12.940) return 'North Pattaya';
  if (lat >= 12.928) return 'Central Pattaya';
  if (lat >= 12.905 && (lat < 12.918 || (lat < 12.926 && lng < PRATUMNAK_COAST_LNG))) return 'Pratumnak';
  if (lat >= 12.918) return 'South Pattaya';
  if (lat >= 12.862) return 'Jomtien';
  if (lat >= 12.780) return 'Na Jomtien';
  return 'Bang Saray';
}

// Phuket: tourist areas from coordinates. Dot Property's subdistricts are too large for a map
// (Choeng Thale is Bang Tao, Laguna, Layan and part of Surin; Karon is Karon and Kata; Rawai is
// Rawai and Nai Harn). The west coast is cut into bands from north to south, each up to the hills
// behind its beach; the borders are approximate (about 500 m).
export const PHUKET_TOURIST_DISTRICTS = [
  'Mai Khao', 'Nai Yang', 'Nai Thon', 'Layan', 'Bang Tao & Laguna', 'Surin', 'Kamala', 'Patong',
  'Karon', 'Kata', 'Nai Harn', 'Rawai',
];
// The rest of the island, named so that a map can still show it or leave it out.
export const PHUKET_OTHER_DISTRICTS = ['Chalong', 'Cape Panwa', 'Kathu', 'Phuket Town', 'Pa Khlok & Cape Yamu', 'Thalang'];
const TOURIST = new Set(PHUKET_TOURIST_DISTRICTS);

const inPhuket = (lat, lng) => lat > 7.74 && lat < 8.21 && lng > 98.25 && lng < 98.47;

// West-coast bands: [southern latitude, name, the band ends inland at this longitude].
const PHUKET_WEST = [
  [8.100, 'Mai Khao', 98.335],
  [8.062, 'Nai Yang', 98.335],
  [8.035, 'Nai Thon', 98.335],
  [8.018, 'Layan', 98.335],
  [7.983, 'Bang Tao & Laguna', 98.345],
  [7.962, 'Surin', 98.315],
  [7.925, 'Kamala', 98.310],
  [7.870, 'Patong', 98.315],
  [7.832, 'Karon', 98.318],
  [7.800, 'Kata', 98.318],
];

export function phuketDistrict(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inPhuket(lat, lng)) return null;
  if (lat < 7.800) return lng < 98.317 ? 'Nai Harn' : 'Rawai';
  // Rawai runs north behind Kata's hills to Chalong's southern edge (Saiyuan).
  if (lat < 7.822 && lng >= 98.318 && lng < 98.375) return 'Rawai';
  // Inland of Layan (Ban Don, "East Bang Tao") is sold as Bang Tao.
  if (lat >= 8.018 && lat < 8.035 && lng >= 98.315 && lng < 98.345) return 'Bang Tao & Laguna';
  for (const [south, name, inland] of PHUKET_WEST) if (lat >= south) { if (lng < inland) return name; break; }
  if (lat >= 7.970 && lng >= 98.370) return 'Pa Khlok & Cape Yamu';
  if (lat < 7.840 && lng >= 98.375) return 'Cape Panwa';
  if (lat >= 7.840 && lat < 7.970 && lng >= 98.365) return 'Phuket Town';
  if (lat >= 7.875 && lat < 7.940 && lng < 98.365) return 'Kathu';
  if (lat < 7.875 && lng < 98.375) return 'Chalong';
  return 'Thalang';
}

const titleCase = (s) => String(s).toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase());

// The district a buyer would name: Pattaya's tourist districts by coordinates; in Bangkok the
// district (khet: Khlong Toei, Watthana, Sathon), as the subdistricts are too small to compare;
// elsewhere the subdistrict from the listing.
export function districtOf(listing) {
  const pattaya = pattayaDistrict(listing.latitude, listing.longitude);
  if (pattaya) return { district: pattaya, districtSource: 'coordinates' };
  const phuket = phuketDistrict(listing.latitude, listing.longitude);
  if (phuket) return { district: phuket, districtSource: 'coordinates', touristArea: TOURIST.has(phuket) };
  if (/bangkok/i.test(listing.province ?? '') && listing.city) return { district: titleCase(String(listing.city).replace(/-/g, ' ')), districtSource: 'listing' };
  if (listing.subdistrict) return { district: titleCase(listing.subdistrict), districtSource: 'listing' };
  return { district: null, districtSource: null };
}
