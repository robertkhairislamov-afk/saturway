# Claude: how we work in this repository

The owner (Mozart Standard Co., Pattaya, Thailand) runs an Apify Store portfolio on the account
`robertosan16` and talks in Russian: answer in Russian, short and plain, outcome first.

## Where things are

- `apify/PLAN.md`: the full history and status of every Actor, decision and open task. **Read its
  last sections first** (newest at the end).
- `apify/actors/*`: one folder per Actor (code, `.actor` schemas, README, tests: `npm test`).
- `apify/marketing/icon-prompts.md`: icon prompts, numbered; the owner generates and uploads icons.
- Work branch: `claude/gifted-dirac-sv0ed6` (commit and push there; no pull requests unless asked).

## Deploying to Apify

- The API token is the `APIFY_TOKEN` environment variable. Never print, log or commit it, and never
  ask for tokens or passwords in chat.
- Deploy = upload the Actor folder as source files (`PUT /v2/acts/{id}/versions/0.1` with
  `sourceType: SOURCE_FILES`, skipping `node_modules`, `storage`, `test`), then build tag `latest`.
- New Actors are created **private**. The owner publishes them, uploads icons and posts. Prices:
  pay per event `apify-default-dataset-item`, tiers FREE/BRONZE/SILVER/GOLD+ (e.g. $5, 4.50, 4,
  3.50 per 1000). Price changes are the owner's decision.
- Test on the platform with real runs (empty input and a real input) before saying it works.
  Never start deliberately failing runs on published Actors (they count in the success rate and the
  quality score); test error paths locally.

## Rules (agreed with the owner)

- **Money first (rule of 27.11.2026).** Judge every idea by feasibility and earnings before the
  technical side: who pays, how much, how soon, what it costs. Earnings decide how much we can
  afford to try and fail (more income → bigger subscription → more attempts). Start every proposal
  with the money estimate, labelled as data (with a source) or as an estimate; say "unknown" when
  it is. Do not present estimates with a confident tone.

- Respect robots.txt. No CAPTCHA solving, no bot-protection bypass (DataDome, Cloudflare,
  "Security check" pages): drop such sources. Send an honest User-Agent naming the tool, not a
  browser imitation. Read sites at a gentle pace.
- Do not use undocumented internal APIs behind protected forms. Do not bypass country access
  rules: data.dubai (ex Dubai Pulse) is officially for users inside the UAE; the owner's friend in
  Dubai downloads it there and passes the open files.
- No personal data of private people: no owners, no individual developers' contacts, no private
  sellers' names or phones. Agencies and companies are fine.
- Open data licences: Dubai's Open Data Licence allows commercial products built on the data but
  forbids selling the raw data; sell analysis, not raw rows, and credit the source.
- Never disable TLS checks or unset HTTPS_PROXY. If a safety check denies an action, do not
  work around it; report it.
- No fake runs, users or reviews; no money spent on ads; no mass automated outreach. Do not write
  or translate review text for sites that forbid AI-written reviews; remind about incentive
  disclosure.
- The owner's email support@mozartstandard.com is private: do not send it to outside services
  without asking (it is fine as the support address inside our own READMEs).
- Thai property Actor: internal use only. Bangkok runs are manual (no schedule).
- Check facts before claiming them; when a result is uncertain, say so.
- Before recommending any service (payments, banks, platforms, tools), check that it works for the
  owner's actual case first: a Thai private limited company (Mozart Standard Co., Ltd.), Thai
  address, foreign director. Read the service's own eligibility page and say the result up front
  (lesson of 28.11.2026: Wise Business does not onboard Thai limited companies).
- Prices: the owner does not want price increases (after the Google Play increase on 9.11 its
  paying users stopped). Do not propose raising prices.
- Check the terms of use of every source BEFORE building, not only robots.txt; when extending an
  existing Actor, re-check its source and its code against these rules too (lesson of 30.11.2026:
  the AliExpress Actor was published without a terms check and passes a bot check with a browser
  User-Agent and rotating residential addresses). A terms risk is the owner's decision; a bot check
  or CAPTCHA is not: drop the source.
- **Before proposing any new Actor or feature**, show the owner a short check first and ask "do
  it?" only after it: (1) the source's or API's terms, (2) bot protection, (3) access from the
  owner's case (Thailand, Thai company), (4) money: competitors' users and prices. If any point is
  "no", say so and do not propose the work (lesson of 30.11.2026: AliExpress details were proposed
  before these checks).
- `.claude/settings.json` allows one command by the owner's request: `curl` with the honest
  User-Agent `aliexpress-scraper-check` to www.aliexpress.com. It is not a licence to bypass checks.

## Payouts (checked 29–30.11.2026)

- Apify pays developers by PayPal or Wise ($20 minimum) or bank transfer (SWIFT from Czechia, SHA,
  $100 minimum, intermediaries $10–50, up to 14 days). Billing details: Insights → Payouts →
  Billing details; changing only the payment method needs no new identity check.
- From Thailand only the bank transfer works: PayPal Payouts does not include Thailand (the October
  payout $24.26 was declined), and Wise has stopped issuing currencies and account details for
  Thai customers (Wise support, 29.11); Wise Business in Thailand takes only freelancers and sole
  proprietors, not Co., Ltd. A personal PayPal Thailand account needs a Thai ID (NDID).
- Decision: the portfolio stays the company's business; payouts go by bank transfer to the
  company's Thai account; the company pays its tools (Claude, Apify) from it. Future: when Wise
  opens in Thailand, the portfolio may pass to Robert (DTV, Wise Business freelancer account
  open) if he runs it himself; order and conditions are in PLAN.md. A monthly scheduled task
  (2nd, 14:34 Bangkok) checks Wise's Thailand pages.
- Never route payouts through another person's account (friend, intermediary, "we receive PayPal
  for you" services): Apify checks the beneficial owner; false details can forfeit the balance.

## Open work (30.11.2026)

1. **Payouts**: the owner enters the company's bank details in Apify (Different method). The
   declined $24.26 should roll over; $100 expected around March–April 2027 (estimate).
2. **AliExpress Actor**: parked by the owner (30.11), stays as is; maybe later. Product details from
   `/item/` pages are not built (bot check). The official API forbids reselling its data with our
   own key (API Use Agreement 7.3.2, 7.9); a bring-your-own-key Actor needs a developer account,
   which guides say requires an AliExpress seller account in 6 countries (unverified).
3. **Workday Jobs Scraper**: deprecated, still blocked (429 from Apify, 29.11); owner's decision
   pending on cancelling monetization and unpublishing.
4. **Honest User-Agent**: google-play, app-store, thai-property and aliexpress still send a browser
   User-Agent; fix them (check that each source still answers an honest client).
5. **App Data All-in-One**: published 28.11; month result on 28.12 (scheduled): users and revenue,
   search positions against the 27.11 baseline.
6. **UAE Property Deals**: stays published by the owner's decision (Property Finder's terms forbid
   automated access); waiting for the Dubai friend on rebuilding it on official DLD data. DLD CSV:
   add CSV input once the owner uploads the first file.
7. Reviews offer (Apify, $20): TrustRadius rejected the review (16.11), so the reward form cannot be
   completed; do not send it.
8. Thai property: Pattaya weekly schedule runs on Mondays with page checks.
