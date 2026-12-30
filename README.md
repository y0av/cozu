# Cozu

Free, game-ready 3D models for games, apps and film, at [cozu.xyz](https://cozu.xyz/?ref=github-readme). No account, no key.
Models are under CC BY 4.0: use them in commercial work and credit each one with its line, which links
back to its page on cozu.xyz.

This repository is the site, the API and the MCP server. The models are not here: their files and their
catalog entries live in Firebase Storage, and publishing a model changes nothing in this repo.

## For agents and scripts

- MCP server (Streamable HTTP): `https://cozu.xyz/mcp`
  ```
  claude mcp add --transport http cozu https://cozu.xyz/mcp
  ```
  Tools: `search_assets`, `get_asset`, `get_attribution`, `list_categories`.
- Agent skill (`skills/cozu/SKILL.md`): when to use Cozu, which file to pick per engine, and how to credit.
  ```
  npx skills add y0av/cozu
  ```
- JSON API: `https://cozu.xyz/api/v1/assets.json`, `/api/v1/assets/{id}.json`, `/api/v1/search?q=`,
  OpenAPI at `/api/v1/openapi.json`.
- `https://cozu.xyz/llms.txt`, `/llms-full.txt`, and every model as Markdown at `/assets/{id}.md`.

Docs: [cozu.xyz/developers](https://cozu.xyz/developers?ref=github-readme).

## How it is built

- **Site:** [Astro](https://astro.build), static output. Pages, the JSON API, OpenAPI, Markdown and
  llms.txt are all generated at build time from the catalog, which `scripts/fetch-catalog.mjs` downloads
  from Storage into `src/content/assets/` (gitignored) before every build. Preview renders are pulled
  from Storage at build and turned into AVIF and WebP.
- **Design:** the [design-taste-frontend](https://github.com/Leonxlnx/taste-skill) kit (MIT), copied
  unchanged into `public/kit/`, with the page's own CSS in `src/styles/site.css`. The 3D viewer
  ([model-viewer](https://modelviewer.dev), with the meshopt decoder in `public/vendor/`) loads only when
  someone asks for it.
- **Hosting:** Firebase Hosting. **Files:** Firebase Storage, public read under `assets/` (immutable
  cache headers, one folder per model version) and `catalog/` (one JSON entry per model).
- **Function:** one Cloud Function (`functions/`, Node 22) serves `/mcp` and `/api/v1/search`. It reads
  the static catalog and caches it for five minutes.

```
src/content/assets/   generated: the catalog from Storage, one JSON file per model
src/lib/              site constants, licences, the catalog and its Markdown form
src/pages/            pages and the generated API endpoints
functions/            the MCP server and search
scripts/              publish-asset.mjs (publish a model), patch-catalog.mjs (set facts on published entries), fetch-catalog.mjs (catalog for the build), who-is-calling.mjs, check-brackets.py,
                      indexnow.mjs (tell search engines which pages a deploy changed)
.github/workflows/     deploy.yml: deploy Hosting and the Cloud Function on every push to main
public/kit/           the design kit (MIT, see public/kit/LICENSE.txt)
```

## Publishing a model

Nothing is committed. The model's catalog entry (title, summary, description, licence, stats, previews,
downloads) stays with the model's own files, and one command publishes it:

```
npm run publish-asset -- <entry.json> <package folder> [zip file]
```

It uploads the package to `assets/<id>/<version>/` (a version already in Storage is refused: bump it),
fills the entry's file list with sizes and checksums, writes the entry to `catalog/<id>.json`, and starts
the deploy workflow. That needs `gcloud` signed in with write access to the bucket and `gh` signed in.

Facts the package does not change (today `moving`, what moves) can be set on published entries without a
new version: `node scripts/patch-catalog.mjs <dir>`, with one `<id>.json` of fields per model in `<dir>`
(`--dry-run` first). It writes the entries back to `catalog/` and starts one deploy.

GitHub Actions (`.github/workflows/deploy.yml`) builds and deploys the site on every push to `main` and on
demand, and deploys the Cloud Function when its code changed. The sitemap, JSON API, Markdown pages and
llms.txt are regenerated on every build. The build stops if the catalog cannot be read or is empty.
After each Hosting deploy, `scripts/indexnow.mjs` compares the new sitemap with the one that was live and
sends every new, updated or removed page to IndexNow, which passes it to Bing and the engines it shares
with. The key file is `public/70c87900ebb7907d0d8370d3d2d3e29e.txt`.

To take a model down, delete `catalog/<id>.json` and run the workflow (`gh workflow run deploy.yml`).
Storage rules are deployed by hand: `npm run deploy`.

## Analytics

One Google Analytics property sees people, agents and bots, each hit labelled with a `traffic` user
property (`human`, `agent` or `bot`) and a `client_type` (browser, ai_agent, ai_crawler, search_crawler,
script, headless, link_preview, ...).

- **Pages:** the Google Analytics tag in `src/layouts/Base.astro`, loaded after the page finishes. Events:
  `search`, `view_3d`, `move_part`, `copy_credit`. Cookies are off by default in the EEA, the UK and Switzerland.
- **Visit notes:** when a page is hidden or left, `Base.astro` sends `POST /_v` to the function with the page,
  the referrer, a `?ref=` tag if the link had one, the seconds in view, the scroll depth, whether a person
  clicked, typed or tapped (trusted input events only), and what was done on the page (searches with their
  result counts, 3D views, moving parts, download clicks). The function logs it as `page_visit`, not to
  Analytics. Crawlers that run the page's script rarely hide or leave a page, and never touch it: a visit note
  with `interacted: 1` is a person.
- **Downloads, API, MCP:** the Cloud Function counts each call and sends it with the Measurement Protocol
  (`functions/track.js`): `download` (every file URL goes through `/dl/`, which redirects to Storage),
  `api_search`, `mcp_call`. A `via` parameter says where a download or search came from: `site`, `mcp`,
  `api`, `llms`, `md` or `skill` (the agent skill adds `via=skill`, and search results asked for with it hand
  back download URLs tagged the same way).
- **Crawlers and agents reading pages or files:** Hosting request logging is on; the log sink
  `hosting-to-analytics` sends entries to the Pub/Sub topic `hosting-requests`, whose push subscription
  `hosting-requests-to-api` delivers them to the function (`/_ingest/hosting`), which sends
  `server_request` for everything except people's page views (the tag counts those).

A browser User-Agent alone does not count as a person, because scrapers send one. A download is `human` only
when its link came from a cozu.xyz page that ran the site's script (the page adds `js=1`, and the Analytics ids
once the tag loads); other browser-like callers are `bot` with `client_type` `unverified_browser`. Cozu's own
tools name themselves `cozu-<tool>` in the User-Agent (`cozu-internal`, `cozu-livecheck`): their events go to
Cloud Logging marked `internal` and never to Analytics.

To see who the callers are, `node scripts/who-is-calling.mjs [days] [--ips]` groups the request logs by network
(AS number and owner, looked up through Team Cymru's DNS service) with each network's User-Agents. It needs
`gcloud` signed in with log read access.

Secrets in Secret Manager: `GA_MP_SECRET` (Measurement Protocol key) and `INGEST_TOKEN` (shared with the
push subscription). Every event is also written to Cloud Logging as a `track <event>` line, with `vid` (a
salted hash of the caller's address and User-Agent, which groups one caller's events) and `net` (the network
part of the address: the first three numbers of an IPv4 address, the first 48 bits of an IPv6 one). Full
addresses stay in the Hosting and Cloud Run request logs, which Cloud Logging keeps for 30 days, as the privacy
page says. The log sink `cozu-events` copies the `track` lines to the log bucket `cozu-events`, kept for ten
years, with Log Analytics on and linked to the BigQuery dataset `cozu_events` for SQL. The counts and page
requests from before 15 Dec 2026 are archived without addresses in the private
`sources/_analytics/` folder of the Storage bucket.

Links Cozu places elsewhere carry a `?ref=` tag naming the place (`github-readme`, `public-apis`,
`awesome-mcp`, `mcp-so`), so a visit from a page that hides its address (GitHub sends only `github.com`)
still says where it came from.

`node scripts/visitors.mjs [days] [--week] [--pdf file] [--telegram] [--no-index] [--no-uses]` reports who used the site from these counts
(`scripts/report/report.js` collects it through the BigQuery dataset, `scripts/report/report-pdf.js` lays it out as
a PDF; `npm ci` in `scripts/report` once). Every Monday at 08:00 the build server runs it from cron with `--week
--telegram`, which sends the last full week to Telegram as a PDF. It covers: people (browsers on home or
mobile networks that clicked or typed), with how they arrived, the pages they read and what they downloaded;
the AI assistants and agents that searched or looked assets up through the MCP server or the API, what they asked
for and which files they then took (a download is an agent's when it comes from the same network within three
hours), and the scripts that took files without asking first; each asset's week (views and downloads by people,
agents, models taken, Google appearances and index state); every search since the counts began that still finds
nothing, asked again of the live search and word by word, and the searches that assets published since have
answered; and a tally of the bots. Networks are looked
up in the free iptoasn.com database. `COZU_OWN_ASNS` (comma-separated AS numbers) counts the operator's own
networks apart. With a Search Console login (the command is at the top of the script), it adds the Google searches the
site appeared in, with clicks, appearances and positions, and asks Google which of the sitemap's pages it has
indexed (one URL Inspection call per page, about two minutes in all; `--no-index` skips it).

It also looks for public projects that use the models (`scripts/report/uses.js`): GitHub files that carry the credit
line or a model's address, repositories that hold one of our files (found by file name, proved by size and SHA-256),
and what people showed us through the "Made with Cozu" issue form, which the asset pages, the licence page and the
agents' text link to. It needs a signed-in `gh` and takes about five minutes; `--no-uses` skips it.

## Develop

```
npm install
npm run dev
```

## Licence

The code in this repository is MIT (see `LICENSE`). The models are under the licence on their own pages,
CC BY 4.0 unless stated, and are not part of this repository.
