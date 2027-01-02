// Runs one ATS adapter: reads every company board, filters the jobs, optionally skips jobs seen
// in earlier runs, respects the item limits and the user's maximum charge, and saves the jobs.
// Adapters with `companyMode` can instead save one record per hiring company (see companies.js).

import { createCompanyCollector } from './companies.js';
import { createJobFilter } from './filters.js';
import { createHttpClient } from './http.js';
import { normalizeInput } from './input.js';
import { nextSeenIds, openSeenJobs } from './state.js';
import { nextChecks, openCompanyHistory, summarizeCompany } from './summary.js';

// Pay-per-event: the platform charges this event for every item pushed to the default dataset.
const ITEM_EVENT = 'apify-default-dataset-item';
const DETAIL_BATCH = 48;
// The progress message is sent at most this often while jobs are saved.
const STATUS_EVERY_MS = 3000;
// Company mode reads up to this many jobs per company that may be saved, and at least MIN_JOBS_READ.
const JOBS_READ_PER_COMPANY = 20;
const MIN_JOBS_READ = 1000;
// Time kept before the run's time limit to save the results and finish.
const TIME_RESERVE_MS = 3 * 60 * 1000;
// Residential proxy traffic allowed (page text, a few times the bytes on the wire): 4 MB to start,
// and 40 KB more for every result saved, about a third of what a result earns.
const RESIDENTIAL_FREE_BYTES = 4e6;
const RESIDENTIAL_BYTES_PER_RESULT = 4e4;

export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

function parseCompanies(adapter, values, log) {
  const companies = [];
  const rejected = [];
  const keys = new Set();
  for (const value of values) {
    try {
      const company = adapter.parseCompany(value);
      if (keys.has(company.key)) continue;
      keys.add(company.key);
      companies.push({ ...company, input: value });
    } catch (error) {
      const message = error instanceof TypeError ? 'this is not a valid name or URL.' : error.message;
      log.warning(`Skipping "${value}": ${message}`);
      rejected.push({ input: value, company: null, jobsFound: 0, jobsMatched: 0, jobsSaved: 0, error: message });
    }
  }
  return { companies, rejected };
}

export async function runScraper(Actor, adapter, rawInput, log) {
  // Adapters whose sources are not company boards (Dice searches) turn their input into sources first.
  const prepared = adapter.prepareInput ? adapter.prepareInput(rawInput) : rawInput;
  const input = normalizeInput(prepared, adapter.exampleInput);
  // What the adapter left out of the input (All-in-One: removed or unknown job sites). Named in the log and the final message.
  const inputNotices = adapter.inputNotices === true && Array.isArray(prepared.inputNotices) ? prepared.inputNotices : [];
  for (const notice of inputNotices) log.warning(`Input: ${notice}.`);
  const [one, many] = adapter.sourceNames ?? ['company', 'companies'];
  // "3 companies"; adapters with several kinds of sources count each kind: "1 search and 2 companies".
  const countOf = (sources) => (adapter.sourceKinds
    ? Object.entries(adapter.sourceKinds)
      .map(([kind, [single, plural]]) => [sources.filter((source) => source.kind === kind).length, single, plural])
      .filter(([count]) => count > 0)
      .map(([count, single, plural]) => `${count} ${count === 1 ? single : plural}`)
      .join(' and ')
    : `${sources.length} ${sources.length === 1 ? one : many}`);

  const { companies, rejected } = parseCompanies(adapter, input.companies, log);
  if (input.usedExample) log.warning(`No ${many} in the input, so the example is used: ${companies.map((company) => company.id).join(', ')}.`);
  if (companies.length === 0) throw new Error(`No ${adapter.title} ${one} could be read from the input. ${rejected[0]?.error ?? ''}`.trim());

  // Sites read through rotating sessions (LinkedIn) use Apify datacenter proxies on the platform, and
  // residential proxies only once the site limits most datacenter requests. An Apify Proxy set in
  // the input (the residential one was the default) means the same; own proxy URLs are used as
  // they are. Local runs connect directly.
  const atHome = Boolean(Actor.isAtHome?.());
  const ownProxy = Boolean(input.proxyConfiguration?.proxyUrls?.length);
  const tiered = adapter.cheapProxyFirst === true && atHome && !ownProxy;
  const inputGroups = input.proxyConfiguration?.apifyProxyGroups ?? [];
  const firstTier = inputGroups.length && !inputGroups.includes('RESIDENTIAL') ? { useApifyProxy: true, apifyProxyGroups: inputGroups } : { useApifyProxy: true };
  const proxyConfiguration = !tiered && (input.proxyConfiguration?.useApifyProxy || ownProxy)
    ? await Actor.createProxyConfiguration(input.proxyConfiguration)
    : undefined;
  const http = createHttpClient({
    proxyConfiguration,
    // Sites that limit direct requests (Dice) continue through Apify Proxy.
    fallbackProxy: adapter.proxyFallback ? () => Actor.createProxyConfiguration({ useApifyProxy: true }) : undefined,
    // Without a proxy in the input (All-in-One reading LinkedIn), the same datacenter-first rotation.
    rotatingProxy: atHome ? () => Actor.createProxyConfiguration(tiered ? firstTier : { useApifyProxy: true }) : undefined,
    rotatingEscalation: atHome && !ownProxy ? () => Actor.createProxyConfiguration({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] }) : undefined,
    onEscalate: (reason) => log.warning(`${adapter.title} is limiting the datacenter proxy (${reason}); continuing through Apify residential proxies.`),
    // Residential traffic is paid by the Actor, so it may cost only a part of what the results earn.
    escalationBudget: () => RESIDENTIAL_FREE_BYTES + RESIDENTIAL_BYTES_PER_RESULT * (companyMode ? saved / JOBS_READ_PER_COMPANY : saved),
    onBudgetSpent: (bytes) => log.warning(`Residential proxies used ${(bytes / 1e6).toFixed(1)} MB for ${saved} results; continuing through datacenter proxies only, which may be slower or find fewer jobs.`),
    // Sites that refuse the platform's own addresses (Indeed) go through Apify Proxy there.
    datacenterProxy: Actor.isAtHome?.() ? () => Actor.createProxyConfiguration({ useApifyProxy: true }) : undefined,
    onFallback: () => log.info(`${adapter.limitNotice ?? `${adapter.title} is limiting direct requests`}; continuing through Apify Proxy.`),
  });
  // The run's time limit, set by Apify: requests stop a few minutes before it (a tenth of the run
  // for short limits), so the jobs found so far are saved and the run ends normally instead of
  // timing out, which also bills the rest of the hour.
  const timeoutAt = Date.parse(process.env.ACTOR_TIMEOUT_AT ?? process.env.APIFY_TIMEOUT_AT ?? '');
  let outOfTime = false;
  const timeGuard = Number.isFinite(timeoutAt)
    ? setTimeout(() => {
      outOfTime = true;
      log.warning('Stopping a few minutes before the run\'s time limit to save the results; raise the timeout in the run options to get more.');
      http.stop?.();
    }, Math.max(0, timeoutAt - Date.now() - Math.min(TIME_RESERVE_MS, (timeoutAt - Date.now()) / 10)))
    : null;
  timeGuard?.unref?.();
  // "Hiring companies": jobs are grouped by employer and only the companies are saved, at the end.
  const companyMode = input.outputMode === 'companies' && adapter.companyMode === true;
  if (input.outputMode === 'companies' && !companyMode) log.warning(`${adapter.title} has no hiring-companies output; saving jobs.`);
  const collector = companyMode ? createCompanyCollector({ excludeStaffingAgencies: input.excludeStaffingAgencies, byName: adapter.companyKeyByName === true }) : null;
  // Company records need no job descriptions.
  // Adapters read their own input options (StepStone company details) from `options`.
  const context = { http, log, keywords: input.keywords, includeDescription: companyMode ? false : input.includeDescription, options: rawInput ?? {} };
  const filter = createJobFilter(input);
  const seenJobs = input.onlyNew ? await openSeenJobs(Actor, adapter.name) : null;
  // Free company summary (Career Page): its own dataset, and the user's history of job counts.
  const summaries = adapter.companySummary && !companyMode && rawInput?.companySummary !== false
    ? { dataset: await Actor.openDataset({ alias: 'companies' }), history: await openCompanyHistory(Actor), saved: 0 }
    : null;
  let budget = Actor.getChargingManager().calculateMaxEventChargeCountWithinLimit(ITEM_EVENT);

  let saved = 0;
  let finished = 0;
  // Adapters that search several sites name each job; the same job from another source is skipped.
  const savedKeys = new Map();
  // Source reads can overlap. Dataset writes share a budget and a deduplication index.
  let writeChain = Promise.resolve();
  let writeFailure = null;
  const pendingHistory = [];
  // In company mode the limits count companies, saved at the end (the ones with most jobs first).
  // Jobs are read up to JOBS_READ_PER_COMPANY per company that may be saved: a few jobs make one
  // company, so reading every job of a large search for a short list of companies costs more than
  // the list earns.
  const companiesWanted = Math.min(input.maxItems > 0 ? input.maxItems : Infinity, budget);
  const jobsToRead = Number.isFinite(companiesWanted) ? Math.max(MIN_JOBS_READ, companiesWanted * JOBS_READ_PER_COMPANY) : Infinity;
  const roomLeft = () => (companyMode
    ? (budget > 0 ? jobsToRead - saved : 0)
    : Math.min(input.maxItems > 0 ? input.maxItems - saved : Infinity, budget - saved));

  // Progress while the run works: jobs saved, sources finished and the ones in progress, so a long
  // source does not look like a stalled run. Messages go out in order, at most every few seconds.
  const working = new Set();
  let statusSentAt = 0;
  let statusChain = Promise.resolve();
  const showProgress = (force = false) => {
    if (!force && Date.now() - statusSentAt < STATUS_EVERY_MS) return statusChain;
    statusSentAt = Date.now();
    const names = [...new Set([...working].map((company) => company.label ?? company.id))];
    const now = names.length > 0 ? `; working on ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}` : '';
    const text = companyMode
      ? `Read ${saved} jobs of ${collector.size} companies, finished ${finished} of ${countOf(companies)}${now}`
      : `Saved ${saved} jobs, finished ${finished} of ${countOf(companies)}${now}`;
    statusChain = statusChain.then(() => Actor.setStatusMessage(text)).catch(() => {});
    return statusChain;
  };

  const toOutput = (job, scrapedAt) => {
    if (input.includeDescription) return { ...job, scrapedAt };
    const { descriptionText, descriptionHtml, ...rest } = job;
    return { ...rest, scrapedAt };
  };

  async function saveSummary(company, jobs, stats, listedToEnd) {
    const found = company.resolved ?? company;
    const facts = adapter.summaryFacts?.(company, input, listedToEnd) ?? { complete: listedToEnd };
    const id = `${adapter.name}|${found.key}`;
    const checks = await summaries.history.load(id);
    const record = summarizeCompany({
      ...facts,
      company: found.id,
      ats: facts.ats ?? jobs.find((job) => job.ats)?.ats ?? adapter.name,
      jobs,
      matchingJobs: stats.jobsMatched,
      savedJobs: stats.jobsSaved,
      checks,
    });
    await summaries.dataset.pushData(record);
    summaries.saved++;
    if (record.openJobs != null) await summaries.history.save(id, record.companyName, nextChecks(checks, record.openJobs));
  }

  async function scrapeCompany(company) {
    const stats = { input: company.input, company: company.id, jobsFound: 0, jobsMatched: 0, jobsSaved: 0, error: null };
    let before = null;
    try {
      if (seenJobs) before = await seenJobs.load(company.key);
    } catch (error) {
      stats.error = `Cannot read "Only new jobs" history: ${error.message}`;
      log.warning(`${company.id}: ${stats.error}`);
      return stats;
    }
    if (before?.size === 0) log.info(`${company.id}: first run with "Only new jobs"; saving all current jobs and remembering them for next time.`);
    const listed = new Set();
    const handled = new Set();
    // Every listed job, matching or not, for the company summary.
    const allJobs = summaries ? [] : null;
    // The adapter gave all its pages (no stop for limits).
    let listedToEnd = false;
    let listingComplete = true;
    // Set when the limit was reached while details of listed jobs were still to load.
    let cutShort = false;
    const room = () => Math.min(roomLeft(), input.maxItemsPerCompany > 0 ? input.maxItemsPerCompany - stats.jobsSaved : Infinity);

    const sourceContext = { ...context, remaining: room };
    let detailError;
    // Recheck capacity and duplicate ownership after the preceding write has settled.
    function save(jobs) {
      if (!jobs.length) return room() > 0 && !writeFailure;
      const write = writeChain.then(() => commit(jobs));
      writeChain = write.catch(() => {});
      return write;
    }
    async function commit(jobs) {
      if (writeFailure) throw writeFailure;
      const fresh = adapter.dedupeKey ? jobs.filter((job) => {
        const owner = savedKeys.get(adapter.dedupeKey(job));
        if (!owner || owner === company.key) return true;
        stats.duplicates = (stats.duplicates ?? 0) + 1;
        handled.add(job.jobId);
        return false;
      }) : jobs;
      const taken = fresh.slice(0, Math.max(0, room()));
      if (taken.length > 0) {
        if (companyMode) {
          for (const job of taken) collector.add(job, company.id);
        } else {
          const scrapedAt = new Date().toISOString();
          try {
            const receipt = await Actor.pushData(taken.map((job) => toOutput(job, scrapedAt)));
            if (receipt?.eventChargeLimitReached && receipt.chargedCount < taken.length) {
              taken.length = receipt.chargedCount;
              budget = saved + taken.length;
            }
          } catch (error) {
            // A failed request can have an uncertain outcome. Never resubmit a paid batch.
            writeFailure = new Error(`Dataset write not confirmed: ${error.message}`);
            http.stop();
            throw writeFailure;
          }
        }
        saved += taken.length;
        stats.jobsSaved += taken.length;
        for (const job of taken) {
          handled.add(job.jobId);
          if (adapter.dedupeKey) savedKeys.set(adapter.dedupeKey(job), company.key);
        }
        showProgress();
      }
      // A full run needs no more pages: requests still in progress for other sources end now (with
      // company summaries they finish, one request per board, so those companies are summarized).
      if (roomLeft() <= 0 && !summaries) http.stop?.();
      return room() > 0;
    }

    async function loadDetails(partials) {
      const concurrency = company.site === 'workday' ? 1 : (adapter.detailConcurrency ?? 8);
      const jobs = await mapWithConcurrency(partials, concurrency, async (partial) => {
        // Once other sources fill the run, the remaining details are not loaded.
        if (room() <= 0 || writeFailure || outOfTime || detailError?.siteLimited) {
          cutShort = true;
          return null;
        }
        try {
          return await adapter.completeJob(partial, company, sourceContext);
        } catch (error) {
          if (error.stopped) {
            cutShort = true;
            return null;
          }
          stats.detailErrors = (stats.detailErrors ?? 0) + 1;
          if (!detailError || error.siteLimited) detailError = error;
          log.warning(`${company.id}: could not load job ${partial.jobId}: ${error.message}`);
          return null;
        }
      });
      const matching = [];
      for (const job of jobs) {
        if (!job) continue;
        if (filter.matches(job)) matching.push(job);
        else handled.add(job.jobId);
      }
      return matching;
    }

    // Finish each page before advancing. A later network fault cannot discard this page.
    async function processQueue(queue) {
      while (queue.length > 0) {
        const space = room();
        if (space <= 0 || writeFailure || outOfTime) return false;
        // Details are loaded only for as many jobs as can still be saved.
        const batch = queue.splice(0, adapter.completeJob ? Math.min(DETAIL_BATCH, space) : queue.length);
        const matching = adapter.completeJob ? await loadDetails(batch) : batch;
        stats.jobsMatched += matching.length;
        if (!(await save(matching))) return false;
        if (detailError?.siteLimited || cutShort) return false;
      }
      return true;
    }

    try {
      let broke = false;
      for await (const page of adapter.listJobs(company, sourceContext)) {
        // The summary counts every job the board listed, also once the run is full.
        if (allJobs) for (const job of page) if (job?.jobId && !listed.has(job.jobId)) allJobs.push(job);
        if (room() <= 0 || writeFailure || outOfTime) {
          listingComplete = false;
          broke = true;
          break;
        }
        const queue = [];
        for (const job of page) {
          if (!job?.jobId || listed.has(job.jobId)) continue;
          listed.add(job.jobId);
          stats.jobsFound++;
          if (before?.has(job.jobId)) continue;
          if (filter.matches(job)) queue.push(job);
          else handled.add(job.jobId);
        }
        if (!(await processQueue(queue))) {
          listingComplete = false;
          broke = true;
          break;
        }
      }
      listedToEnd = !broke;
      if (cutShort || outOfTime || company.inner?.coverageLimited) listingComplete = false;
    } catch (error) {
      listingComplete = false;
      // Stopped because other sources filled the run: not a failure of this source.
      if (!error.stopped) {
        stats.error = error.message;
        log.warning(`${company.id}: ${error.message}`);
      }
    }

    if (detailError) {
      listingComplete = false;
      stats.error ??= `${stats.detailErrors} job detail request(s) failed: ${detailError.message}`;
    }
    if (outOfTime && !listedToEnd) stats.error ??= 'Run time limit reached before reading the entire source.';
    if (!listingComplete) stats.listingComplete = false;
    // A directory search summarizes only the companies with saved jobs.
    if (summaries && !stats.error && allJobs.length > 0 && (!company.fromDirectory || stats.jobsSaved > 0)) {
      try {
        await saveSummary(company, allJobs, stats, listedToEnd);
      } catch (error) {
        log.warning(`${company.id}: company summary not saved: ${error.message}`);
      }
    }

    if (seenJobs && (listingComplete || handled.size > 0)) {
      const ids = nextSeenIds({ before, listed, handled, listingComplete });
      const persist = async () => {
        try {
          await seenJobs.save(company.key, ids);
        } catch (error) {
          const message = `Could not update "Only new jobs" history, results may repeat: ${error.message}`;
          stats.error = [stats.error, message].filter(Boolean).join('. ');
          log.warning(`${company.id}: ${message}`);
        }
      };
      if (companyMode) pendingHistory.push(persist);
      else await persist();
    }
    if (before) stats.jobsNew = [...listed].filter((id) => !before.has(id)).length;
    const duplicates = stats.duplicates ? `, ${stats.duplicates} duplicates of jobs from other sources skipped` : '';
    // A directory search reads thousands of boards: only the ones with saved jobs are logged.
    if (!company.fromDirectory || stats.jobsSaved > 0) {
      log.info(`${company.id}: ${stats.jobsFound} jobs${before ? `, ${stats.jobsNew} new` : ''}, ${stats.jobsMatched} matching, ${stats.jobsSaved} saved${duplicates}.`);
    }
    return stats;
  }

  // With a few sources every start and finish is shown; with thousands (a directory search) the
  // message is throttled, and sources never wait for it: status updates go out one at a time.
  const showEach = companies.length <= 50;
  const results = await mapWithConcurrency(companies, adapter.companyConcurrency ?? 5, async (company) => {
    if (writeFailure || outOfTime) return { input: company.input, company: company.id, jobsFound: 0, jobsMatched: 0, jobsSaved: 0, error: writeFailure?.message ?? 'Time limit reached before starting this source.' };
    if (roomLeft() <= 0) return { input: company.input, company: company.id, jobsFound: 0, jobsMatched: 0, jobsSaved: 0, error: null, skipped: 'limit reached' };
    working.add(company);
    showProgress(showEach);
    const stats = await scrapeCompany(company);
    working.delete(company);
    finished++;
    showProgress(showEach);
    return stats;
  });
  if (timeGuard) clearTimeout(timeGuard);
  // The final message of the run comes after every progress message.
  await statusChain;

  const summary = [...results, ...rejected];
  // Company mode: the companies with most jobs first, as many as the limits allow.
  let companiesSaved = 0;
  let companiesFound = 0;
  if (companyMode) {
    const records = collector.records();
    companiesFound = records.length;
    const kept = records.slice(0, Math.min(input.maxItems > 0 ? input.maxItems : Infinity, budget));
    for (let start = 0; start < kept.length; start += 500) {
      const batch = kept.slice(start, start + 500);
      const receipt = await Actor.pushData(batch);
      if (receipt?.eventChargeLimitReached && receipt.chargedCount < batch.length) {
        companiesSaved += receipt.chargedCount;
        budget = companiesSaved;
        break;
      }
      companiesSaved += batch.length;
    }
    if (companiesSaved === kept.length) await mapWithConcurrency(pendingHistory, 4, persist => persist());
  }
  await Actor.setValue('SUMMARY', {
    ats: adapter.name,
    ...(companyMode ? { output: 'companies', companiesSaved, companiesFound, jobsRead: saved, companiesSkipped: collector.skipped } : { jobsSaved: saved }),
    ...(summaries ? { companySummaries: summaries.saved } : {}),
    companies: summary,
  });
  if (writeFailure) throw writeFailure;
  const { requests, retried, limited, blocked } = http.stats;
  if (retried > 0) log.info(`${requests} requests; ${retried} tried again after ${limited} rate limits and ${blocked} empty or blocked pages.`);

  const failed = results.filter((result) => result.error);
  // A run fails only when nothing could be read; jobs already saved are delivered, and the
  // status message names what failed (for example a site that limited requests midway).
  if (failed.length === results.length && saved === 0) {
    throw new Error(failed.length === 1 ? failed[0].error : `All ${failed.length} ${many} failed. First error: ${failed[0].error}`);
  }
  let stopped = null;
  if (outOfTime) stopped = 'stopped before the run\'s time limit';
  else if (companyMode) {
    if (companiesSaved < companiesFound && companiesSaved >= budget) stopped = 'stopped at the maximum cost per run';
    else if (companiesSaved < companiesFound) stopped = `kept the ${companiesSaved} companies with most jobs of ${companiesFound}${saved >= jobsToRead ? ` among the first ${saved} jobs` : ''}`;
  } else if (saved >= budget) stopped = 'stopped at the maximum cost per run';
  else if (input.maxItems > 0 && saved >= input.maxItems) stopped = `stopped at the limit of ${input.maxItems} jobs`;
  const notes = [];
  // The status message names the sources that failed, so a run that finished is not mistaken for full coverage.
  if (failed.length > 0) {
    const names = failed.slice(0, 3).map((result) => result.company).join(', ');
    notes.push(`${failed.length} failed: ${names}${failed.length > 3 ? ' and more, see the run summary' : ''}`);
  }
  if (rejected.length > 0) notes.push(`${rejected.length} skipped as invalid`);
  notes.push(...inputNotices);
  if (companyMode && collector.skipped.staffing > 0) notes.push(`${collector.skipped.staffing} staffing agencies left out`);
  if (companyMode && collector.skipped.hidden > 0) notes.push(`${collector.skipped.hidden} jobs of unnamed or confidential employers left out`);
  if (stopped) notes.push(stopped);
  const companiesText = countOf(companies);
  const newText = input.onlyNew ? 'new ' : '';
  const notesText = notes.length > 0 ? ` (${notes.join(', ')})` : '';
  let message;
  if (saved === 0 && failed.length === 0 && !stopped) message = `No ${newText}jobs matched the filters in ${companiesText}${inputNotices.length > 0 ? ` (${inputNotices.join(', ')})` : ''}.`;
  else if (companyMode) message = `Saved ${companiesSaved} hiring companies from ${saved} ${newText}jobs in ${companiesText}${notesText}.`;
  else message = `Saved ${saved} ${newText}jobs from ${companiesText}${notesText}.`;
  if (summaries?.saved > 0) message += ` Free company summaries: ${summaries.saved}.`;
  log.info(message);
  return { saved: companyMode ? companiesSaved : saved, message, summary };
}
