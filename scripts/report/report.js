// The visitors report's data, from Cozu's own counts (the `track` lines, kept long term in the cozu-events log
// bucket and queried through its linked BigQuery dataset), the networks in iptoasn.com's free database, the live
// search, and Google Search Console. scripts/visitors.mjs prints it, or lays it out as a PDF (report-pdf.js) and
// sends it to Telegram; the build server does that every Monday from cron.
import { gunzipSync } from 'node:zlib';

const PROJECT = 'cozu-a';
const VIEW = '`cozu-a.cozu_events._AllLogs`';
const SITE = 'https://cozu.xyz';
const UA = 'cozu-report/1';   // Cozu's own tools name themselves cozu-<tool>: kept out of the analytics
const DAY = 864e5;
export const TZ = 'Asia/Jerusalem';

// hosting companies, clouds and CDNs: a browser string from one of these is a program, not a person at home
const HOSTING = /amazon|aws|google|microsoft|azure|apple|meta platforms|facebook|digitalocean|linode|akamai|ovh|hetzner|vultr|choopa|contabo|leaseweb|alibaba|tencent|huawei|oracle|cloudflare|fastly|scaleway|online s\.a\.s|m247|datacamp|cdn77|hostinger|ionos|1&1|godaddy|rackspace|softlayer|ibm|kamatera|hostwinds|colocrossing|psychz|quadranet|servers\.com|zenlayer|g-core|gcore|stark industries|aeza|hostroyale|data ?cent|hosting|server|cloud|vps|colo|cdn|internet archive|censys|shodan|zscaler|netskope|private relay/i;

async function bigquery(token, query) {
  const base = `https://bigquery.googleapis.com/bigquery/v2/projects/${PROJECT}`;
  const call = async (url, init) => {
    const r = await fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    const j = await r.json();
    if (!r.ok) throw new Error(`BigQuery: ${j.error?.message || r.status}`);
    return j;
  };
  let res = await call(`${base}/queries`, { method: 'POST', body: JSON.stringify({ query, useLegacySql: false, timeoutMs: 120000, maxResults: 20000 }) });
  const job = res.jobReference;
  const rows = [];
  for (let i = 0; i < 200; i++) {
    if (res.jobComplete === false) {
      res = await call(`${base}/queries/${job.jobId}?location=${job.location}&timeoutMs=60000&maxResults=20000`);
      continue;
    }
    const names = res.schema.fields.map((f) => f.name);
    for (const r of res.rows || []) rows.push(Object.fromEntries(r.f.map((c, k) => [names[k], c.v])));
    if (!res.pageToken) return rows;
    res = await call(`${base}/queries/${job.jobId}?location=${job.location}&pageToken=${encodeURIComponent(res.pageToken)}&maxResults=20000`);
  }
  throw new Error('BigQuery: too many pages');
}

// ---- networks: the address's network part (track.js netOf) looked up in iptoasn.com's ranges
const toBig = (ip) => {
  if (!ip.includes(':')) return ip.split('.').reduce((n, x) => (n << 8n) + BigInt(Number(x) || 0), 0n);
  const [h, t = ''] = ip.split('::');
  const a = h ? h.split(':') : [], b = t ? t.split(':') : [];
  const full = ip.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return full.reduce((n, x) => (n << 16n) + BigInt(parseInt(x, 16) || 0), 0n);
};

/** Owner, country and kind (home, hosting, own) of each network part, from the gzipped iptoasn.com database. */
export function lookupNets(nets, gz, ownAsns = new Set()) {
  const want = { 4: [], 6: [] };
  for (const net of new Set(nets)) if (net) { const ip = net.split('/')[0]; want[ip.includes(':') ? 6 : 4].push([toBig(ip), net]); }
  for (const f of [4, 6]) want[f].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out = new Map(), at = { 4: 0, 6: 0 };
  if (gz) {
    // the file is sorted by range start within each family: one pass, a pointer per family
    for (const line of gunzipSync(gz).toString('utf8').split('\n')) {
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const f = line.slice(0, tab).includes(':') ? 6 : 4, list = want[f];
      if (at[f] >= list.length) continue;
      const [s, e, asn, cc, name] = line.split('\t');
      const start = toBig(s), end = toBig(e);
      while (at[f] < list.length && list[at[f]][0] < start) at[f]++;
      while (at[f] < list.length && list[at[f]][0] <= end) {
        if (asn !== '0') out.set(list[at[f]][1], { asn, cc, name: name.trim() });
        at[f]++;
      }
    }
  }
  const info = new Map();
  for (const net of new Set(nets)) {
    const n = out.get(net);
    info.set(net, n ? { ...n, kind: ownAsns.has(n.asn) ? 'own' : HOSTING.test(n.name) ? 'hosting' : 'home' } : { asn: '?', cc: '??', name: 'unknown network', kind: 'home' });
  }
  return info;
}

export async function fetchAsnDb() {
  const r = await fetch('https://iptoasn.com/data/ip2asn-combined.tsv.gz', { headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error(`iptoasn.com: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
/** Where a visit came from, in words: the ?ref= tag, else the referring site, else none. */
function source(v) {
  if (v.ref) return `tag ${v.ref}`;
  const h = hostOf(v.page_referrer);
  if (!h || h === 'cozu.xyz') return 'direct';
  if (/^google\./.test(h) || h.includes('googlequicksearchbox')) return 'Google';
  if (/bing\.com$/.test(h)) return 'Bing';
  if (/duckduckgo/.test(h)) return 'DuckDuckGo';
  if (/baidu/.test(h)) return 'Baidu';
  if (/yandex/.test(h)) return 'Yandex';
  if (h === 'github.com') return 'GitHub';
  return h;
}
const dayKey = (t) => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });   // YYYY-MM-DD in Israel time
const weekKey = (t) => { const d = new Date(`${dayKey(t)}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };

/** Run fn over items, at most n at a time; the results keep the items' order. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const k = next++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

/** The live search's answer for q: how many assets it finds and their ids, or null when the search is down. */
async function liveSearch(q, limit = 5) {
  try {
    const r = await (await fetch(`${SITE}/api/v1/search?q=${encodeURIComponent(q)}&limit=${limit}`, { headers: { 'user-agent': UA } })).json();
    return { count: r.count || 0, ids: (r.results || []).map((x) => x.id) };
  } catch { return null; }
}

// words that say how a model should look or what file it comes in, not what it is: a search is not retried on them alone
const STOP = new Set(['the', 'and', 'for', 'with', 'free', 'model', 'models', 'asset', 'assets', 'game', 'ready', 'pack', 'set', 'kit',
  'realistic', 'stylized', 'stylised', 'low', 'poly', 'lowpoly', 'pbr', 'fbx', 'obj', 'glb', 'gltf', 'blend', 'mesh', 'prop', 'props']);
const MODEL_FILE = /\.(zip|glb|gltf|fbx|obj|blend|usdz)$/i;
const ASSET_API = /^\/api\/v1\/assets(?:\.json|\/([^/]+)\.json)$/;
const pagePath = (u) => (u.replace(SITE, '').replace(/\/+$/, '') || '/');

/**
 * Collect the report for the `days` before `until`. token: a Google access token for BigQuery (cloud-platform);
 * gscToken: one with the webmasters.readonly scope, or null; asnDb: the gzipped iptoasn.com file, or null;
 * inspect: ask Google which of the sitemap's pages it has indexed (one URL Inspection call per page).
 */
export async function collect({ token, gscToken, asnDb, days = 7, until = Date.now(), weeks = 12, ownAsns = new Set(), inspect = true }) {
  const since = until - days * DAY;
  const historyFrom = Math.min(since, until - weeks * 7 * DAY);
  const notInternal = '(json_payload.internal IS NULL OR NOT BOOL(json_payload.internal))';
  const notBot = "(JSON_VALUE(json_payload.traffic) != 'bot' OR JSON_VALUE(json_payload.agent) LIKE '%connector%')";
  const googleP = gscToken ? searchConsole(gscToken, since, until).catch((e) => ({ error: e.message })) : Promise.resolve({ error: 'no Search Console login' });
  const indexP = gscToken && inspect ? indexCoverage(gscToken).catch((e) => ({ error: e.message })) : Promise.resolve(gscToken ? null : { error: 'no Search Console login' });
  const catalogP = fetch(`${SITE}/api/v1/assets.json`, { headers: { 'user-agent': UA } }).then((r) => r.json()).then((j) => j.assets || []).catch(() => []);
  const [rows, bots, dlByTraffic, askRows] = await Promise.all([
    bigquery(token, `SELECT UNIX_MILLIS(timestamp) AS t, TO_JSON_STRING(json_payload) AS p FROM ${VIEW}
      WHERE timestamp >= TIMESTAMP_MILLIS(${Math.floor(historyFrom)}) AND timestamp < TIMESTAMP_MILLIS(${Math.floor(until)}) AND ${notInternal}
      AND (JSON_VALUE(json_payload.event) IN ('page_visit', 'download', 'mcp_call', 'api_search')
        OR (JSON_VALUE(json_payload.event) = 'server_request' AND STARTS_WITH(JSON_VALUE(json_payload.path), '/api/v1/assets')))
      AND ${notBot}`),
    bigquery(token, `SELECT JSON_VALUE(json_payload.agent) AS agent, COUNT(*) AS n FROM ${VIEW}
      WHERE timestamp >= TIMESTAMP_MILLIS(${Math.floor(since)}) AND timestamp < TIMESTAMP_MILLIS(${Math.floor(until)}) AND ${notInternal}
      AND JSON_VALUE(json_payload.traffic) = 'bot' GROUP BY agent ORDER BY n DESC LIMIT 12`),
    bigquery(token, `SELECT JSON_VALUE(json_payload.traffic) AS traffic, COUNT(*) AS n FROM ${VIEW}
      WHERE timestamp >= TIMESTAMP_MILLIS(${Math.floor(since)}) AND timestamp < TIMESTAMP_MILLIS(${Math.floor(until)}) AND ${notInternal}
      AND JSON_VALUE(json_payload.event) = 'download' GROUP BY traffic`),
    // every search ever asked (the counts began on 15 Dec 2026), for the running list of searches that find nothing
    bigquery(token, `SELECT UNIX_MILLIS(timestamp) AS t, TO_JSON_STRING(json_payload) AS p FROM ${VIEW}
      WHERE timestamp < TIMESTAMP_MILLIS(${Math.floor(until)}) AND ${notInternal} AND ${notBot}
      AND ((JSON_VALUE(json_payload.event) IN ('api_search', 'mcp_call') AND JSON_VALUE(json_payload.query) IS NOT NULL)
        OR (JSON_VALUE(json_payload.event) = 'page_visit' AND JSON_VALUE(json_payload.events) LIKE '%search:%'))`),
  ]);
  const all = rows.map((r) => ({ t: Number(r.t), ...JSON.parse(r.p) })).sort((a, b) => a.t - b.t);
  const askEvents = askRows.map((r) => ({ t: Number(r.t), ...JSON.parse(r.p) }));
  const nets = lookupNets([...all, ...askEvents].map((e) => e.net), asnDb, ownAsns);
  const netOf = (e) => nets.get(e.net) || { asn: '?', cc: '??', name: 'unknown network', kind: 'home' };

  // people: browsers on home or mobile networks that clicked, typed or tapped; a page view's last note holds its totals
  function peopleIn(from, to) {
    const views = new Map();
    for (const e of all) if (e.event === 'page_visit' && e.t >= from && e.t < to) views.set(e.pv || `${e.vid}${e.t}`, e);
    const byVid = new Map(), own = new Set(), hosting = new Set();
    for (const v of views.values()) {
      const n = netOf(v);
      if (n.kind === 'own') { own.add(v.vid); continue; }
      if (n.kind === 'hosting' || v.traffic !== 'human') { hosting.add(v.vid); continue; }
      if (!byVid.has(v.vid)) byVid.set(v.vid, []);
      byVid.get(v.vid).push(v);
    }
    const people = new Map([...byVid].filter(([, vs]) => vs.some((v) => v.interacted)));
    const downloads = all.filter((e) => e.event === 'download' && e.t >= from && e.t < to && people.has(e.vid));
    return { views, people, own, hosting, downloads };
  }
  const week = peopleIn(since, until);
  const people = [...week.people].map(([vid, views]) => {
    views.sort((a, b) => a.t - b.t);
    const ua = views[0].ua || '';
    return {
      vid, net: netOf(views[0]), browser: views[0].agent, device: /Android|iPhone|iPad|Mobile/.test(ua) ? 'phone' : 'desktop',
      first: views[0].t, from: source(views[0]),
      views: views.map((v) => ({ t: v.t, path: v.path, seconds: v.seconds || 0, scroll: v.scroll || 0, events: v.events || '' })),
      downloads: week.downloads.filter((d) => d.vid === vid).map((d) => ({ t: d.t, asset: d.asset, version: d.version, file: d.file })),
    };
  }).sort((a, b) => a.first - b.first);
  const prev = peopleIn(since - days * DAY, since);

  // the week day by day, and the weeks before it
  const daily = [];
  for (let t = since; t < until - 1; t += DAY) {
    const d = dayKey(t + DAY / 2);
    daily.push({ day: d, people: people.filter((p) => p.views.some((v) => dayKey(v.t) === d)).length, downloads: week.downloads.filter((x) => dayKey(x.t) === d).length });
  }
  const weekly = [];
  for (let w = weekKey(historyFrom); w <= weekKey(until - 1);) {
    const from = Date.parse(`${w}T00:00:00+02:00`), to = from + 7 * DAY;
    const p = peopleIn(Math.max(from, historyFrom), Math.min(to, until));
    const firstNote = all.find((e) => e.event === 'page_visit');
    if (firstNote && firstNote.t < to) weekly.push({ week: w, people: p.people.size, downloads: p.downloads.length,
      toolCalls: all.filter((e) => e.event === 'mcp_call' && e.tool && !e.tool.startsWith('__') && e.t >= from && e.t < to).length });
    const n = new Date(`${w}T12:00:00Z`); n.setUTCDate(n.getUTCDate() + 7); w = n.toISOString().slice(0, 10);
  }

  // AI assistants and agents: one caller is one visitor id, named by its MCP initialize call. A caller searched
  // (search_assets, the search API), looked assets up (get_asset, the asset API) or only connected (a probe).
  const clientOf = new Map();
  for (const e of all) if (e.mcp_client && e.vid) clientOf.set(e.vid, e.mcp_client);
  const callers = new Map();
  // the operator's own networks are Cozu's own checks and tests
  for (const e of all.filter((x) => x.t >= since && (x.event === 'mcp_call' || x.event === 'api_search' || (x.event === 'server_request' && ASSET_API.test(x.path || ''))) && netOf(x).kind !== 'own')) {
    const key = e.vid || `${e.agent}|${e.mcp_client || ''}`;
    if (!callers.has(key)) callers.set(key, { vid: e.vid, netPart: e.net, first: e.t, last: e.t, client: clientOf.get(e.vid) || e.mcp_client || e.agent, net: netOf(e),
      calls: 0, tools: new Set(), queries: new Set(), lookups: new Set(), downloads: [], kind: e.event === 'mcp_call' ? 'MCP' : 'API' });
    const c = callers.get(key);
    c.calls++;
    c.last = e.t;
    if (e.event === 'server_request') {
      const slug = e.path.match(ASSET_API)[1];
      if (slug) c.lookups.add(decodeURIComponent(slug)); else c.tools.add('catalog');
      continue;
    }
    if (e.tool && !e.tool.startsWith('__')) c.tools.add(e.tool);
    if (e.tool === 'get_asset') { if (e.query) c.lookups.add(String(e.query).trim().toLowerCase()); }
    else if (e.query) c.queries.add(e.query);
  }

  // downloads that are not people's: a caller's when it has the same visitor id, or the same network from 15 minutes
  // before its first call to 3 hours after its last (an agent often fetches the files with another program)
  const callerList = [...callers.values()];
  const scripts = new Map();
  let crawlerDownloads = 0;
  for (const d of all.filter((e) => e.event === 'download' && e.t >= since && !week.people.has(e.vid) && netOf(e).kind !== 'own')) {
    const c = callerList.find((k) => k.vid && k.vid === d.vid)
      || callerList.filter((k) => k.netPart === d.net && d.t >= k.first - 15 * 60e3 && d.t <= k.last + 3 * 3600e3).sort((a, b) => Math.abs(a.last - d.t) - Math.abs(b.last - d.t))[0];
    if (c) { c.downloads.push(d); continue; }
    if (d.traffic === 'human') { crawlerDownloads++; continue; }
    const key = `${d.agent}|${d.net}`;
    if (!scripts.has(key)) scripts.set(key, { client: d.agent, net: netOf(d), first: d.t, downloads: [] });
    scripts.get(key).downloads.push(d);
  }
  // what a caller or script took: each asset with its files
  const took = (ds) => {
    const m = new Map();
    for (const d of ds) { if (!m.has(d.asset)) m.set(d.asset, new Set()); m.get(d.asset).add(d.file); }
    return [...m].map(([asset, files]) => ({ asset, files: [...files], models: [...files].filter((f) => MODEL_FILE.test(f)).length }));
  };
  const used = (c) => c.tools.size || c.queries.size || c.lookups.size || c.downloads.length;
  const agents = callerList.filter(used).sort((a, b) => a.first - b.first)
    .map((c) => ({ ...c, tools: [...c.tools], queries: [...c.queries], lookups: [...c.lookups], took: took(c.downloads), downloads: c.downloads.length }));
  const probes = callerList.filter((c) => !used(c));
  const otherScripts = [...scripts.values()].sort((a, b) => b.downloads.length - a.downloads.length)
    .map((s) => ({ client: s.client, net: s.net, first: s.first, downloads: s.downloads.length, took: took(s.downloads) }));

  // searches: every one ever asked on the site, the API or the MCP server (not by bots or the operator), asked again
  // of the live search. Still empty: the build list. Found now, and only by assets published since it was first asked:
  // a new asset answered it. A search that finds nothing is retried word by word, to tell "we have nothing like it"
  // from "the words did not match".
  const catalog = await catalogP;
  const byId = new Map(catalog.map((a) => [a.id, a]));
  const norm = (q) => String(q || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const byQ = new Map();
  const ask = (t, q, who, via) => {
    q = norm(q);
    if (q.length < 2) return;
    if (!byQ.has(q)) byQ.set(q, { q, n: 0, week: 0, who: new Set(), via: new Set(), first: t, last: t });
    const s = byQ.get(q);
    s.n++; s.who.add(who); s.via.add(via);
    s.first = Math.min(s.first, t); s.last = Math.max(s.last, t);
    if (t >= since) s.week++;
  };
  for (const e of askEvents) {
    if (netOf(e).kind === 'own') continue;
    if (e.event === 'page_visit') for (const m of (e.events || '').matchAll(/search:([^;=]+)=\d+/g)) ask(e.t, m[1], e.vid, 'site');
    else if (e.tool !== 'get_asset') ask(e.t, e.query, e.vid || e.agent, e.event === 'mcp_call' ? 'MCP' : 'API');
  }
  const searched = (await pool([...byQ.values()], 8, async (s) => ({ ...s, who: s.who.size, via: [...s.via], live: await liveSearch(s.q) }))).filter((s) => s.live);
  const emptySearches = searched.filter((s) => s.week && !s.live.count).map((s) => ({ q: s.q, n: s.week })).sort((a, b) => b.n - a.n || a.q.localeCompare(b.q));
  const unmet = searched.filter((s) => !s.live.count).sort((a, b) => b.who - a.who || b.n - a.n || b.last - a.last);
  await pool(unmet.slice(0, 40), 6, async (s) => {
    s.near = [];
    for (const w of [...new Set(s.q.split(/[^a-z0-9]+/))].filter((x) => x.length >= 3 && !STOP.has(x))) {
      const r = await liveSearch(w, 1);
      if (r?.count) s.near.push({ word: w, count: r.count, title: byId.get(r.ids[0])?.title || r.ids[0] });
    }
  });
  const answered = searched.filter((s) => s.live.count && s.live.ids.every((id) => byId.get(id)?.published > dayKey(s.first)))
    .map((s) => ({ q: s.q, n: s.n, who: s.who, first: s.first, by: s.live.ids.map((id) => byId.get(id).title) })).sort((a, b) => b.who - a.who || b.n - a.n);

  const google = await googleP, index = await indexP;

  // each asset's week: page views and downloads by people, agents that looked it up or took its files, and Google
  const day0 = dayKey(since), day1 = dayKey(until - 1);
  const per = new Map(catalog.map((a) => [a.id, { id: a.id, title: a.title, isNew: a.published >= day0 && a.published <= day1, views: 0, peopleDownloads: 0, agents: new Set(), agentDownloads: 0, shown: 0, index: null }]));
  const at = (slug) => per.get(slug);
  for (const p of people) for (const v of p.views) { const m = (v.path || '').match(/^\/assets\/([^/?#]+)/); if (m && at(m[1])) at(m[1]).views++; }
  for (const d of week.downloads) if (at(d.asset) && MODEL_FILE.test(d.file || '')) at(d.asset).peopleDownloads++;
  agents.forEach((a, k) => {
    for (const s of a.lookups) at(s)?.agents.add(k);
    for (const t of a.took) if (at(t.asset)) { at(t.asset).agents.add(k); at(t.asset).agentDownloads += t.models; }
  });
  for (const s of otherScripts) for (const t of s.took) if (at(t.asset)) at(t.asset).agentDownloads += t.models;
  if (!google.error) for (const p of google.pages) { const m = p.page.match(/^\/assets\/([^/?#]+)/); if (m && at(m[1])) at(m[1]).shown += p.impressions; }
  if (index && !index.error) for (const p of index.pages) { const m = p.page.match(/^\/assets\/([^/?#]+)$/); if (m && at(m[1])) at(m[1]).index = p; }
  const assets = [...per.values()].map((a) => ({ ...a, agents: a.agents.size }))
    .filter((a) => a.isNew || a.views || a.peopleDownloads || a.agents || a.agentDownloads || a.shown)
    .sort((a, b) => (b.peopleDownloads + b.agentDownloads) - (a.peopleDownloads + a.agentDownloads) || b.views - a.views || b.agents - a.agents || b.shown - a.shown || b.isNew - a.isNew);

  const dl = Object.fromEntries(dlByTraffic.map((r) => [r.traffic, Number(r.n)]));
  return {
    since, until, days,
    firstNote: all.find((e) => e.event === 'page_visit')?.t || null,
    counts: {
      people: people.length, prevPeople: prev.people.size, pageViews: people.reduce((n, p) => n + p.views.length, 0),
      humanDownloads: week.downloads.length, prevHumanDownloads: prev.downloads.length, crawlerDownloads,
      agentDownloads: dl.agent || 0, botDownloads: dl.bot || 0, own: week.own.size, hosting: week.hosting.size,
      toolCalls: all.filter((e) => e.event === 'mcp_call' && e.t >= since && e.tool && !e.tool.startsWith('__')).length,
      agentsThatTook: agents.filter((a) => a.took.length).length,
    },
    sources: Object.entries(people.reduce((m, p) => ({ ...m, [p.from]: (m[p.from] || 0) + 1 }), {})).sort((a, b) => b[1] - a[1]),
    people, daily, weekly, agents, otherScripts, probes: { count: probes.length, names: [...new Set(probes.map((c) => c.client))] },
    assets, catalogSize: catalog.length, emptySearches, unmet, answered, bots: bots.map((b) => ({ agent: b.agent, n: Number(b.n) })),
    google, index, catalog,
  };
}

/**
 * Which of the sitemap's pages Google has indexed, from Search Console's URL Inspection (one call per page, about
 * 6 seconds each; the quota is 2,000 a day and 600 a minute), and when Google last read the sitemap. Indexed: the
 * page can show in Google's results.
 */
async function indexCoverage(token) {
  const locs = async (u) => [...(await (await fetch(u, { headers: { 'user-agent': UA } })).text()).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
  const urls = [...new Set((await pool(await locs(`${SITE}/sitemap-index.xml`), 4, locs)).flat())];
  if (!urls.length) throw new Error('the sitemap lists no pages');
  const auth = { authorization: `Bearer ${token}`, 'x-goog-user-project': PROJECT };
  const maps = await fetch('https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Acozu.xyz/sitemaps', { headers: auth }).then((r) => r.json()).catch(() => ({}));
  let failed = null;
  const pages = await pool(urls, 10, async (url) => {
    if (failed) return null;
    const r = await fetch('https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ inspectionUrl: url, siteUrl: 'sc-domain:cozu.xyz', languageCode: 'en-GB' }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { failed = `URL Inspection: ${j.error?.message || r.status}`; return null; }
    const s = j.inspectionResult?.indexStatusResult || {};
    return { page: pagePath(url), indexed: s.verdict === 'PASS', state: (s.coverageState || s.verdict || 'unknown').replace(/\s*[\u2013\u2014]\s*/g, ': '), lastCrawl: s.lastCrawlTime ? Date.parse(s.lastCrawlTime) : null };
  });
  if (failed) throw new Error(failed);
  const byState = new Map();
  for (const p of pages) byState.set(p.state, [...(byState.get(p.state) || []), p.page]);
  return {
    total: pages.length, indexed: pages.filter((p) => p.indexed).length, pages,
    sitemaps: (maps.sitemap || []).map((m) => ({ path: pagePath(m.path), read: m.lastDownloaded ? Date.parse(m.lastDownloaded) : null, listed: Number(m.contents?.[0]?.submitted || 0), errors: Number(m.errors || 0), warnings: Number(m.warnings || 0) })),
    byState: [...byState].map(([state, list]) => ({ state, indexed: pages.find((p) => p.state === state).indexed, pages: list.sort() })).sort((a, b) => b.pages.length - a.pages.length),
  };
}

/** What Google showed and what people clicked, from Search Console (its numbers lag two or three days). */
async function searchConsole(token, since, until) {
  const q = async (dimensions, rowLimit, from = since) => {
    const r = await fetch('https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Acozu.xyz/searchAnalytics/query', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-goog-user-project': PROJECT, 'content-type': 'application/json' },
      body: JSON.stringify({ startDate: dayKey(from), endDate: dayKey(until - 1), dimensions, rowLimit }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`Search Console: ${j.error?.message || r.status}`);
    return j.rows || [];
  };
  const [[tot], queries, pages] = await Promise.all([q([], 1), q(['query', 'page'], 200), q(['page'], 200)]);
  const clean = pagePath;
  return {
    clicks: tot?.clicks || 0, impressions: tot?.impressions || 0,
    queries: queries.map((r) => ({ q: r.keys[0], page: clean(r.keys[1]), clicks: r.clicks, impressions: r.impressions, position: r.position }))
      .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions),
    pages: pages.map((r) => ({ page: clean(r.keys[0]), clicks: r.clicks, impressions: r.impressions, position: r.position })).sort((a, b) => b.impressions - a.impressions),
  };
}

/** The end of the last full week, Monday to Sunday in Israel time: this Monday at midnight. */
export function lastWeekEnd(now = new Date()) {
  const d = new Date(`${now.toLocaleDateString('en-CA', { timeZone: TZ })}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  const day = d.toISOString().slice(0, 10);
  const offset = new Date(`${day}T00:00:00Z`).toLocaleString('en-US', { timeZone: TZ, timeZoneName: 'longOffset' }).match(/GMT([+-]\d\d:\d\d)/)?.[1] || '+02:00';
  return Date.parse(`${day}T00:00:00${offset}`);
}

export const where = (n) => `${n.cc} ${n.name.replace(/\s*-\s*/g, ' ').replace(/,\s*[A-Z]{2}$/, '').slice(0, 38)}`;
export const when = (t) => new Date(t).toLocaleString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const span = (r) => `${new Date(r.since).toLocaleDateString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' })} to ${new Date(r.until - 1).toLocaleDateString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', year: 'numeric' })}`;

/** How a project was found (uses.js), and what the search covered. */
export const USE_KIND = { credit: 'credits or links to us', copy: 'has our files', shown: 'shown to us' };
export const usesNote = (u) => `Public GitHub only: ${u.repos}${u.found > u.repos ? ` of ${u.found}` : ''} projects compared with our files, found by the names of ${u.names} models. Private projects, finished games and changed models do not show.`
  + `${u.listings.length ? ` Lists that name the site: ${u.listings.join(', ')}.` : ''}${u.unread || u.failed ? ` Not read: ${u.unread} projects, ${u.failed} searches.` : ''}`;

/** The few lines that go with the PDF in Telegram. */
export function summary(r) {
  const c = r.counts, g = r.google;
  const delta = (a, b) => (b ? ` (${a >= b ? '+' : ''}${a - b} on the week before)` : '');
  const lines = [
    `Cozu visitors, ${span(r)}`,
    `People: ${c.people}${delta(c.people, c.prevPeople)}`,
    `Downloads by people: ${c.humanDownloads}`,
    `AI assistants and agents: ${r.agents.length} used the tools (${c.toolCalls} calls); ${c.agentsThatTook} took files`,
  ];
  const q = [...new Set(r.agents.flatMap((a) => a.queries))].slice(0, 8);
  if (q.length) lines.push(`They asked for: ${q.join(', ')}`);
  const taken = [...new Set([...r.agents, ...r.otherScripts].flatMap((a) => a.took.filter((t) => t.models).map((t) => t.asset)))];
  if (taken.length) lines.push(`Models agents and scripts took: ${taken.slice(0, 8).join(', ')}${taken.length > 8 ? ` and ${taken.length - 8} more` : ''}`);
  if (r.uses && !r.uses.error) {
    const fresh = r.uses.list.filter((x) => x.isNew);
    lines.push(fresh.length ? `New projects using our models: ${fresh.slice(0, 4).map((x) => x.repo).join(', ')}${fresh.length > 4 ? ` and ${fresh.length - 4} more` : ''}` : 'New projects using our models: none found');
  }
  if (!g.error) lines.push(`Google: ${g.clicks} clicks from ${g.impressions} appearances`);
  if (r.index && !r.index.error) lines.push(`Google has indexed ${r.index.indexed} of ${r.index.total} pages`);
  if (r.emptySearches.length) lines.push(`Searches that found nothing: ${r.emptySearches.slice(0, 8).map((s) => s.q).join(', ')}`);
  const newly = r.answered.filter((a) => a.by.some((t) => r.assets.some((x) => x.isNew && x.title === t)));
  if (newly.length) lines.push(`Now answered by new assets: ${newly.slice(0, 6).map((a) => a.q).join(', ')}`);
  return lines.join('\n').slice(0, 1000);
}
