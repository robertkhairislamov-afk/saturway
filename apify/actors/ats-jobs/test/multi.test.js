import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as multi from '../src/adapters/multi.js';
import { normalizeInput } from '../src/core/input.js';

const sitesOf = (keys) => keys.map((key) => /^multi:\/\/([a-z]+)/.exec(key)[1]);

test('multi: countries pick the job boards that cover them', () => {
  const { companies } = multi.prepareInput({ searchQueries: ['data analyst'], countries: ['us', 'DE', 'AU', 'MY', 'HK', 'XX'] });
  assert.deepEqual([...new Set(sitesOf(companies))].sort(), ['dice', 'indeed', 'linkedin', 'seek', 'stepstone', 'wttj']);
  // LinkedIn and Indeed search every country on its own.
  assert.equal(sitesOf(companies).filter((site) => site === 'linkedin').length, 5);
  assert.equal(sitesOf(companies).filter((site) => site === 'indeed').length, 5);
  // Welcome to the Jungle searches all its countries at once.
  const wttjSources = companies.filter((key) => key.startsWith('multi://wttj/')).map((key) => multi.parseCompany(key));
  assert.equal(wttjSources.length, 1);
  assert.deepEqual(wttjSources[0].inner.filters.countries, ['US', 'DE']);
  // Chosen sites only.
  assert.deepEqual(sitesOf(multi.prepareInput({ searchQueries: ['nurse'], countries: ['AU', 'US'], sources: ['seek'] }).companies), ['seek']);
  // Keywords without countries search the United States.
  assert.deepEqual(sitesOf(multi.prepareInput({ searchQueries: ['nurse'] }).companies).sort(), ['dice', 'indeed', 'linkedin', 'wttj']);
  // Countries that only LinkedIn and Indeed cover.
  assert.deepEqual(sitesOf(multi.prepareInput({ searchQueries: ['nurse'], countries: ['IN', 'TR'] }).companies), ['indeed', 'indeed', 'linkedin', 'linkedin']);
  assert.equal(multi.parseCompany(multi.prepareInput({ searchQueries: ['nurse'], countries: ['TR'], sources: ['indeed'] }).companies[0]).id, 'Indeed: nurse in Türkiye');
});

test('multi: Reed searches the UK, InfoJobs Spain by province', () => {
  const sources = (input) => multi.prepareInput({ searchQueries: ['nurse'], ...input }).companies.map((key) => multi.parseCompany(key));
  assert.deepEqual(sources({ countries: ['GB', 'ES'] }).map((source) => source.site).sort(), ['indeed', 'indeed', 'infojobs', 'linkedin', 'linkedin', 'reed', 'wttj']);
  const [reed] = sources({ countries: ['GB'], location: 'Leeds', sources: ['reed'] });
  assert.match(reed.inner.url, /\/jobs\/nurse-jobs-in-leeds$/);
  const [madrid] = sources({ countries: ['ES'], location: 'Madrid', sources: ['infojobs'] });
  assert.deepEqual(madrid.inner.params.provinceIds, ['33']);
  const [remote] = sources({ countries: ['ES'], location: 'Bilbao', remoteOnly: true, sources: ['infojobs'] });
  assert.deepEqual([remote.inner.params.provinceIds, remote.inner.params.teleworkingIds], [[], ['2']]);
  assert.equal(multi.provinceOf('valència'), '49');
  assert.equal(multi.provinceOf('Bizkaia'), '51');
});

test('multi: LinkedIn searches a city with its country, and no remote jobs', () => {
  const place = (input) => multi.prepareInput({ searchQueries: ['python'], sources: ['linkedin'], ...input }).companies
    .map((key) => multi.parseCompany(key).inner.params.location);
  assert.deepEqual(place({ countries: ['DE'], location: 'Berlin' }), ['Berlin, Germany']);
  assert.deepEqual(place({ countries: ['DE', 'FR'], location: 'Berlin' }), ['Germany', 'France']);
  // LinkedIn has no remote filter here, so a remote-only search on LinkedIn alone has nothing to search.
  assert.throws(() => place({ countries: ['US'], remoteOnly: true }), /No selected job site supports/);
  const [key] = multi.prepareInput({ searchQueries: ['python'], countries: ['US'], sources: ['linkedin'], postedWithinDays: 1 }).companies;
  const source = multi.parseCompany(key);
  assert.equal(source.id, 'LinkedIn: python in United States');
  assert.equal(source.inner.params.f_TPR, `r${2 * 86400}`);
});

test('multi: a location applies only to a single country, filters reach every board', () => {
  const [one] = multi.prepareInput({ searchQueries: ['python'], countries: ['DE'], location: 'Berlin', sources: ['stepstone'] }).companies;
  assert.match(multi.parseCompany(one).inner.url, /\/jobs\/python\/in-berlin/);
  const [two] = multi.prepareInput({ searchQueries: ['python'], countries: ['DE', 'FR'], location: 'Berlin', sources: ['stepstone'] }).companies;
  assert.doesNotMatch(multi.parseCompany(two).inner.url, /in-berlin/);
  const remote = multi.prepareInput({ searchQueries: ['python'], countries: ['US', 'AU'], remoteOnly: true, postedWithinDays: 3 }).companies.map((key) => multi.parseCompany(key));
  const bySite = Object.fromEntries(remote.map((source) => [source.site, source.inner]));
  assert.match(bySite.dice.url, /filters\.workplaceTypes=Remote/);
  assert.match(bySite.dice.url, /filters\.postedDate=THREE/);
  assert.deepEqual(bySite.wttj.filters.remoteTypes, ['fulltime']);
  assert.equal(bySite.seek.params.workarrangement, '3');
  assert.equal(bySite.seek.params.daterange, '4');
  assert.deepEqual([bySite.indeed.groups, bySite.indeed.days], [[['DSQF7']], 3]);
});

test('multi: career site links are recognized and keep the keywords as a title filter', async () => {
  const { companies } = multi.prepareInput({
    searchQueries: ['data engineer', 'a|b'],
    companies: ['https://boards.greenhouse.io/airbnb', 'https://jobs.lever.co/zoox', 'https://jobs.ashbyhq.com/ramp', 'https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite', 'https://example.com/careers'],
  });
  // Career links alone search no job board.
  assert.deepEqual(sitesOf(companies.slice(0, 4)), ['greenhouse', 'lever', 'ashby', 'workday']);
  assert.equal(companies[4], 'https://example.com/careers');
  assert.throws(() => multi.parseCompany(companies[4]), /not a supported career site link/);
  const greenhouse = multi.parseCompany(companies[0]);
  assert.deepEqual(greenhouse.queries, ['data engineer', 'a|b']);
  assert.equal(greenhouse.id, 'Greenhouse: airbnb');
  // The keys survive the input reader, which splits plain names at commas.
  const keys = multi.prepareInput({ searchQueries: ['sales, marketing'], countries: ['US'], location: 'New York, NY' }).companies;
  assert.deepEqual(normalizeInput({ companies: keys }).companies, keys);
  // Career site jobs are kept only when the title matches.
  const source = {
    site: 'greenhouse',
    queries: ['data engineer'],
    inner: {},
    adapter: { async *listJobs() { yield [{ jobId: '1', title: 'Senior Data Engineer' }, { jobId: '2', title: 'Designer' }]; } },
  };
  const pages = [];
  for await (const page of multi.listJobs(source, {})) pages.push(page.map((job) => job.jobId));
  assert.deepEqual(pages, [['1']]);
});

test('multi: the example takes a few jobs from each site', () => {
  const example = normalizeInput({}, multi.exampleInput);
  assert.equal(example.usedExample, true);
  assert.deepEqual([example.maxItems, example.maxItemsPerCompany], [50, 10]);
  assert.deepEqual([...new Set(sitesOf(example.companies))].sort(), ['dice', 'indeed', 'linkedin', 'wttj']);
  // An input of its own keeps its own limits.
  assert.equal(normalizeInput({ companies: example.companies }, multi.exampleInput).maxItemsPerCompany, 0);
});

test('multi: the same job on two sites has one key', () => {
  const a = multi.dedupeKey({ title: 'Senior Software Engineer', companyName: 'Zoë GmbH', location: 'Berlin, Germany' });
  const b = multi.dedupeKey({ title: 'senior software-engineer', companyName: 'Zoe GmbH', location: 'Berlin' });
  assert.equal(a, b);
  assert.notEqual(a, multi.dedupeKey({ title: 'Senior Software Engineer', companyName: 'Zoë GmbH', location: 'Munich' }));
});

test('multi: saved tasks that still select Jobstreet search Indeed and LinkedIn in its former countries only', () => {
  const { companies } = multi.prepareInput({ searchQueries: ['accountant'], countries: ['MY', 'US'], sources: ['jobstreet'] });
  const sources = companies.map((key) => multi.parseCompany(key));
  assert.ok(sources.length > 0);
  assert.ok(sources.every((source) => /^(Indeed|LinkedIn): accountant in Malaysia$/.test(source.id)), sources.map((s) => s.id).join('; '));
  assert.throws(() => multi.prepareInput({ searchQueries: ['x'], countries: ['US'], sources: ['nosuchsite'] }), /Unknown job site/);
});

test('multi: removed job sites are skipped, and replaced only when nothing else can be searched', () => {
  const run = (input) => {
    const { companies, inputNotices } = multi.prepareInput({ searchQueries: ['nurse'], ...input });
    return { sites: sitesOf(companies), inputNotices };
  };
  assert.deepEqual(run({ countries: ['US'], sources: ['glassdoor', 'dice'] }), { sites: ['dice'], inputNotices: ['Glassdoor no longer available'] });
  assert.deepEqual(run({ countries: ['US'], sources: ['Glassdoor'] }), {
    sites: ['indeed', 'linkedin'],
    inputNotices: ['Glassdoor no longer available, searched Indeed and LinkedIn instead'],
  });
  // Dice covers no British jobs, so Glassdoor's replacements are searched.
  assert.deepEqual(run({ countries: ['GB'], sources: ['glassdoor', 'dice'] }).sites, ['indeed', 'linkedin']);
  // JobsDB covered only Hong Kong and Thailand.
  assert.deepEqual(multi.prepareInput({ searchQueries: ['nurse'], countries: ['HK', 'US'], sources: ['jobsdb'] }).companies
    .map((key) => multi.parseCompany(key).id), ['Indeed: nurse in Hong Kong', 'LinkedIn: nurse in Hong Kong']);
  assert.throws(() => run({ countries: ['US'], sources: ['jobsdb'] }), /JobsDB no longer available/);
  // A wrong name among good ones does not stop the search; a good input has no notices.
  assert.deepEqual(run({ countries: ['US'], sources: ['dice', 'nosuchsite'] }), { sites: ['dice'], inputNotices: ['unknown job site skipped: nosuchsite'] });
  assert.deepEqual(run({ countries: ['US'], sources: ['Welcome to the Jungle'] }), { sites: ['wttj'], inputNotices: [] });
  // Career site links still run next to a removed site.
  assert.deepEqual(run({ sources: ['glassdoor'], companies: ['https://jobs.lever.co/zoox'] }).sites, ['lever']);
});

test('multi: countries are understood by code or by name', () => {
  const codes = { US: ['us', 'USA', 'U.S.A.', 'United States'], GB: ['UK', 'Great Britain'], DE: ['Germany', 'deutschland'], TR: ['Turkey', 'Türkiye'], NL: ['The Netherlands'], ES: ['España'], AE: ['UAE'] };
  for (const [code, names] of Object.entries(codes)) for (const name of names) assert.equal(multi.countryCodeOf(name), code, name);
  for (const name of ['Atlantis', 'XX', 'constructor', '']) assert.equal(multi.countryCodeOf(name), null, name);
  // "UK" and "GB" are one country, so the city still applies.
  const { companies, inputNotices } = multi.prepareInput({ searchQueries: ['nurse'], countries: ['UK', 'GB', 'Atlantis'], location: 'Leeds', sources: ['linkedin'] });
  assert.deepEqual(companies.map((key) => multi.parseCompany(key).inner.params.location), ['Leeds, United Kingdom']);
  assert.deepEqual(inputNotices, ['unknown country skipped: Atlantis']);
  // An unknown country alone must not search (and charge for) another one.
  assert.throws(() => multi.prepareInput({ searchQueries: ['nurse'], countries: ['Atlantis'] }), /Unknown country code/);
});

test('multi: an input that no chosen site can search says why', () => {
  const error = (input) => { try { multi.prepareInput(input); } catch (e) { return e.message; } return null; };
  assert.match(error({ searchQueries: ['nurse'], countries: ['GB'], sources: ['dice'] }), /Dice covers only United States/);
  assert.match(error({ searchQueries: ['nurse'], countries: ['US'], sources: ['linkedin'], remoteOnly: true }), /LinkedIn cannot search remote jobs only/);
  assert.match(error({ countries: ['US'], sources: ['linkedin'] }), /LinkedIn needs keywords/);
});
