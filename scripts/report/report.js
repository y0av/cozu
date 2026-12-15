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

/**
 * Collect the report for the `days` before `until`. token: a Google access token for BigQuery (cloud-platform);
 * gscToken: one with the webmasters.readonly scope, or null; asnDb: the gzipped iptoasn.com file, or null.
 */
export async function collect({ token, gscToken, asnDb, days = 7, until = Date.now(), weeks = 12, ownAsns = new Set() }) {
  const since = until - days * DAY;
  const historyFrom = Math.min(since, until - weeks * 7 * DAY);
  const notInternal = '(json_payload.internal IS NULL OR NOT BOOL(json_payload.internal))';
  const [rows, bots, dlByTraffic] = await Promise.all([
    bigquery(token, `SELECT UNIX_MILLIS(timestamp) AS t, TO_JSON_STRING(json_payload) AS p FROM ${VIEW}
      WHERE timestamp >= TIMESTAMP_MILLIS(${Math.floor(historyFrom)}) AND timestamp < TIMESTAMP_MILLIS(${Math.floor(until)}) AND ${notInternal}
      AND JSON_VALUE(json_payload.event) IN ('page_visit', 'download', 'mcp_call', 'api_search')
      AND (JSON_VALUE(json_payload.traffic) != 'bot' OR JSON_VALUE(json_payload.agent) LIKE '%connector%')`),
    bigquery(token, `SELECT JSON_VALUE(json_payload.agent) AS agent, COUNT(*) AS n FROM ${VIEW}
      WHERE timestamp >= TIMESTAMP_MILLIS(${Math.floor(since)}) AND timestamp < TIMESTAMP_MILLIS(${Math.floor(until)}) AND ${notInternal}
      AND JSON_VALUE(json_payload.traffic) = 'bot' GROUP BY agent ORDER BY n DESC LIMIT 12`),
    bigquery(token, `SELECT JSON_VALUE(json_payload.traffic) AS traffic, COUNT(*) AS n FROM ${VIEW}
      WHERE timestamp >= TIMESTAMP_MILLIS(${Math.floor(since)}) AND timestamp < TIMESTAMP_MILLIS(${Math.floor(until)}) AND ${notInternal}
      AND JSON_VALUE(json_payload.event) = 'download' GROUP BY traffic`),
  ]);
  const all = rows.map((r) => ({ t: Number(r.t), ...JSON.parse(r.p) })).sort((a, b) => a.t - b.t);
  const nets = lookupNets(all.map((e) => e.net), asnDb, ownAsns);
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

  // AI assistants and agents: one caller is one visitor id, named by its MCP initialize call
  const clientOf = new Map();
  for (const e of all) if (e.mcp_client && e.vid) clientOf.set(e.vid, e.mcp_client);
  const callers = new Map();
  // the operator's own networks are Cozu's own checks and tests
  for (const e of all.filter((x) => (x.event === 'mcp_call' || x.event === 'api_search') && x.t >= since && netOf(x).kind !== 'own')) {
    const key = e.vid || `${e.agent}|${e.mcp_client || ''}`;
    if (!callers.has(key)) callers.set(key, { first: e.t, client: clientOf.get(e.vid) || e.mcp_client || e.agent, net: netOf(e), calls: 0, tools: new Set(), queries: new Set(), kind: e.event === 'api_search' ? 'API' : 'MCP' });
    const c = callers.get(key);
    c.calls++;
    if (e.tool && !e.tool.startsWith('__')) c.tools.add(e.tool);
    if (e.query) c.queries.add(e.query);
  }
  const agents = [...callers.values()].filter((c) => c.tools.size || c.queries.size).sort((a, b) => a.first - b.first)
    .map((c) => ({ ...c, tools: [...c.tools], queries: [...c.queries] }));
  const probes = [...callers.values()].filter((c) => !c.tools.size && !c.queries.size);

  // searches that find nothing: every distinct query of the week asked again of the live search
  const asked = new Map();
  const add = (q) => { q = String(q || '').trim().toLowerCase(); if (q.length > 1) asked.set(q, (asked.get(q) || 0) + 1); };
  for (const e of all.filter((x) => x.t >= since)) {
    if ((e.event === 'api_search' || e.event === 'mcp_call') && e.query) add(e.query);
    if (e.event === 'page_visit' && e.events && netOf(e).kind !== 'own') for (const m of e.events.matchAll(/search:([^;=]+)=\d+/g)) add(m[1]);
  }
  const emptySearches = [];
  await Promise.all([...asked].map(async ([q, n]) => {
    try {
      const r = await (await fetch(`${SITE}/api/v1/search?q=${encodeURIComponent(q)}&limit=1`, { headers: { 'user-agent': UA } })).json();
      if (!r.count) emptySearches.push({ q, n });
    } catch { /* the search is down: skip */ }
  }));
  emptySearches.sort((a, b) => b.n - a.n || a.q.localeCompare(b.q));

  const dl = Object.fromEntries(dlByTraffic.map((r) => [r.traffic, Number(r.n)]));
  const untouched = all.filter((e) => e.event === 'download' && e.t >= since && e.traffic === 'human' && !week.people.has(e.vid) && !week.own.has(e.vid)).length;
  return {
    since, until, days,
    firstNote: all.find((e) => e.event === 'page_visit')?.t || null,
    counts: {
      people: people.length, prevPeople: prev.people.size, pageViews: people.reduce((n, p) => n + p.views.length, 0),
      humanDownloads: week.downloads.length, prevHumanDownloads: prev.downloads.length, crawlerDownloads: untouched,
      agentDownloads: dl.agent || 0, botDownloads: dl.bot || 0, own: week.own.size, hosting: week.hosting.size,
      toolCalls: all.filter((e) => e.event === 'mcp_call' && e.t >= since && e.tool && !e.tool.startsWith('__')).length,
    },
    sources: Object.entries(people.reduce((m, p) => ({ ...m, [p.from]: (m[p.from] || 0) + 1 }), {})).sort((a, b) => b[1] - a[1]),
    people, daily, weekly, agents, probes: { count: probes.length, names: [...new Set(probes.map((c) => c.client))] },
    emptySearches, bots: bots.map((b) => ({ agent: b.agent, n: Number(b.n) })),
    google: gscToken ? await searchConsole(gscToken, since, until).catch((e) => ({ error: e.message })) : { error: 'no Search Console login' },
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
  const clean = (u) => u.replace(SITE, '') || '/';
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

/** The few lines that go with the PDF in Telegram. */
export function summary(r) {
  const c = r.counts, g = r.google;
  const delta = (a, b) => (b ? ` (${a >= b ? '+' : ''}${a - b} on the week before)` : '');
  const lines = [
    `Cozu visitors, ${span(r)}`,
    `People: ${c.people}${delta(c.people, c.prevPeople)}`,
    `Downloads by people: ${c.humanDownloads}`,
    `AI assistants and agents: ${r.agents.length} used the tools (${c.toolCalls} calls)`,
  ];
  const q = [...new Set(r.agents.flatMap((a) => a.queries))].slice(0, 8);
  if (q.length) lines.push(`They asked for: ${q.join(', ')}`);
  if (!g.error) lines.push(`Google: ${g.clicks} clicks from ${g.impressions} appearances`);
  if (r.emptySearches.length) lines.push(`Searches that found nothing: ${r.emptySearches.slice(0, 8).map((s) => s.q).join(', ')}`);
  return lines.join('\n').slice(0, 1000);
}
