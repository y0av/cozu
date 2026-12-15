// Who used cozu.xyz: a report of the last days from Cozu's own counts (the `track` lines of functions/track.js,
// kept long term in the cozu-events log bucket). People's visits come from the pages' visit notes (page_visit),
// grouped by visitor; then downloads, AI assistants and agents using the MCP server and the API, searches that
// still find nothing, and a tally of the bots. Each network part in the counts is looked up in the free
// iptoasn.com database (cached for a week in ~/.cache/cozu), which names its owner and country and tells a
// home or mobile provider from a hosting company.
//
//   node scripts/visitors.mjs [days=7] [--bucket=_Default]
//
// --bucket reads another log bucket: _Default holds the last 30 days, from before the visit notes and network
// parts began (15 Dec 2026), without them.
//
// Needs gcloud signed in with log read access to the project. COZU_OWN_ASNS (AS numbers, comma separated)
// marks the operator's own networks: their visits are counted apart.
// Google search terms come from Search Console, which needs its own read-only login, kept in a separate gcloud
// config folder so the main login is untouched (COZU_GSC_CONFIG overrides the folder):
//   CLOUDSDK_CONFIG=~/.config/gcloud-cozu-gsc gcloud auth application-default login \
//     --scopes=https://www.googleapis.com/auth/webmasters.readonly,https://www.googleapis.com/auth/cloud-platform
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const days = Number(process.argv.find((a) => /^\d+$/.test(a)) || 7);
const since = new Date(Date.now() - days * 864e5);
const OWN = new Set((process.env.COZU_OWN_ASNS || '').split(',').map((s) => s.trim().replace(/^AS/i, '')).filter(Boolean));
const BUCKET = (process.argv.find((a) => a.startsWith('--bucket=')) || '--bucket=cozu-events').slice(9);
const UA = 'cozu-visitors/1';   // Cozu's own tools name themselves cozu-<tool>: kept out of the analytics

// ---- the counts
const raw = execFileSync('gcloud', ['logging', 'read', `jsonPayload.message=~"^track " AND timestamp>="${since.toISOString()}"`,
  `--bucket=${BUCKET}`, '--location=global', '--view=_AllLogs', '--project=cozu-a', '--limit=500000', '--format=json(timestamp,jsonPayload)'],
  { maxBuffer: 1 << 30, encoding: 'utf8' });
const events = JSON.parse(raw).map((x) => ({ t: x.timestamp, ...x.jsonPayload })).filter((e) => !e.internal).sort((a, b) => (a.t < b.t ? -1 : 1));

// ---- networks: iptoasn.com, "start end asn country name" per range, IPv4 and IPv6
const cacheDir = join(homedir(), '.cache', 'cozu');
const dbFile = join(cacheDir, 'ip2asn-combined.tsv.gz');
if (!existsSync(dbFile) || Date.now() - statSync(dbFile).mtimeMs > 7 * 864e5) {
  mkdirSync(cacheDir, { recursive: true });
  const res = await fetch('https://iptoasn.com/data/ip2asn-combined.tsv.gz', { headers: { 'user-agent': UA } });
  if (res.ok) writeFileSync(dbFile, Buffer.from(await res.arrayBuffer()));
  else if (!existsSync(dbFile)) throw new Error(`iptoasn.com: HTTP ${res.status}`);
}
const toBig = (ip) => {
  if (!ip.includes(':')) return ip.split('.').reduce((n, x) => (n << 8n) + BigInt(Number(x) || 0), 0n);
  const [h, t = ''] = ip.split('::');
  const a = h ? h.split(':') : [], b = t ? t.split(':') : [];
  const full = ip.includes('::') ? [...a, ...Array(8 - a.length - b.length).fill('0'), ...b] : a;
  return full.reduce((n, x) => (n << 16n) + BigInt(parseInt(x, 16) || 0), 0n);
};
const ranges = { 4: [], 6: [] };
for (const line of gunzipSync(readFileSync(dbFile)).toString('utf8').split('\n')) {
  const [s, e, asn, cc, name] = line.split('\t');
  if (!s || asn === '0') continue;
  ranges[s.includes(':') ? 6 : 4].push([toBig(s), toBig(e), asn, cc, name]);
}
function lookup(net) {
  if (!net) return null;
  const ip = net.split('/')[0].replace(/::$/, '::1');
  const list = ranges[ip.includes(':') ? 6 : 4], n = toBig(ip);
  let lo = 0, hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, r = list[mid];
    if (n < r[0]) hi = mid - 1; else if (n > r[1]) lo = mid + 1; else return { asn: r[2], cc: r[3], name: r[4] };
  }
  return null;
}
// hosting companies, clouds and CDNs: a browser string from one of these is a program, not a person at home
const HOSTING = /amazon|aws|google|microsoft|azure|apple|meta platforms|facebook|digitalocean|linode|akamai|ovh|hetzner|vultr|choopa|contabo|leaseweb|alibaba|tencent|huawei|oracle|cloudflare|fastly|scaleway|online s\.a\.s|m247|datacamp|cdn77|hostinger|ionos|1&1|godaddy|rackspace|softlayer|ibm|kamatera|hostwinds|colocrossing|psychz|quadranet|servers\.com|zenlayer|g-core|gcore|stark industries|aeza|hostroyale|data ?cent|hosting|server|cloud|vps|colo|cdn|internet archive|censys|shodan|zscaler|netskope|private relay/i;
const nets = new Map();
function netInfo(net) {
  if (!nets.has(net)) {
    const n = lookup(net);
    nets.set(net, n ? { ...n, kind: OWN.has(n.asn) ? 'own' : HOSTING.test(n.name) ? 'hosting' : 'home' } : { asn: '?', cc: '??', name: 'unknown network', kind: 'home' });
  }
  return nets.get(net);
}
const where = (n) => `${n.cc} ${n.name.replace(/\s*-\s*/g, ' ').slice(0, 40)} (AS${n.asn})`;
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const day = (t) => t.slice(5, 16).replace('T', ' ');

// ---- people: visit notes from browsers on home or mobile networks; the last note of a page view has its totals
const views = new Map();
for (const e of events.filter((x) => x.event === 'page_visit')) views.set(e.pv || `${e.vid}${e.t}`, e);
const people = new Map(), own = new Set(), hostingVisitors = new Set();
for (const v of views.values()) {
  const n = netInfo(v.net);
  if (n.kind === 'own') { own.add(v.vid); continue; }
  if (n.kind === 'hosting' || v.traffic !== 'human') { hostingVisitors.add(v.vid); continue; }
  if (!people.has(v.vid)) people.set(v.vid, { vid: v.vid, net: n, ua: v.ua, views: [], downloads: [] });
  people.get(v.vid).views.push(v);
}
const downloads = events.filter((e) => e.event === 'download');
for (const d of downloads) people.get(d.vid)?.downloads.push(d);

const out = [];
const say = (s = '') => out.push(s);
say(`# Cozu visitors, ${since.toISOString().slice(0, 10)} to ${new Date().toISOString().slice(0, 10)}`);
const firstNote = views.size ? [...views.values()].map((v) => v.t).sort()[0] : null;
if (!firstNote || firstNote > since.toISOString()) say(`(visit notes start ${firstNote ? firstNote.slice(0, 10) : 'with the next visit'}: earlier people are only in Google Analytics)`);
// Crawlers on home networks run the page's script too, so a browser string with js=1 proves little: a person
// is a browser that clicked, typed or tapped (trusted input events only), and only their downloads are people's.
const touched = [...people.values()].filter((p) => p.views.some((v) => v.interacted));
for (const p of people.values()) if (!touched.includes(p)) people.delete(p.vid);
const humanDl = downloads.filter((d) => people.has(d.vid));
const untouchedDl = downloads.filter((d) => d.traffic === 'human' && !people.has(d.vid) && !own.has(d.vid));
say();
say(`- ${people.size} people (browsers on home or mobile networks that clicked, typed or tapped), ${[...people.values()].reduce((n, p) => n + p.views.length, 0)} page views`);
say(`- ${humanDl.length} downloads by people; ${untouchedDl.length} by browsers that never clicked (crawlers running the page), ${downloads.filter((d) => d.traffic === 'agent').length} by agents and scripts, ${downloads.filter((d) => d.traffic === 'bot').length} by bots`);
say(`- ${new Set(events.filter((e) => e.event === 'mcp_call' && e.traffic !== 'bot').map((e) => e.vid)).size} MCP clients, ${events.filter((e) => e.event === 'api_search').length} API searches`);
if (own.size) say(`- ${own.size} of the visitors were on your own networks and are left out`);
if (hostingVisitors.size || views.size) say(`- left out: ${hostingVisitors.size} browsers on hosting networks or flagged as automated, and the browsers that never clicked`);

say();
say('## People');
for (const p of [...people.values()].sort((a, b) => (a.views[0].t < b.views[0].t ? -1 : 1))) {
  const first = p.views[0];
  const from = first.ref ? `tag ${first.ref}` : first.page_referrer ? hostOf(first.page_referrer) || first.page_referrer : 'typed or bookmarked';
  const device = /Android|iPhone|iPad|Mobile/.test(p.ua) ? 'phone' : 'desktop';
  say(`- ${day(first.t)} ${where(p.net)}, ${first.agent} on ${device}, from ${from}`);
  for (const v of p.views) say(`  - ${v.path} ${v.seconds}s, scrolled ${v.scroll}%${v.interacted ? '' : ', no clicks'}${v.events ? `: ${v.events}` : ''}`);
  for (const d of p.downloads) say(`  - downloaded ${d.asset} ${d.version} ${d.file}`);
}
if (!people.size) say('(none)');

say();
say('## Downloads by people');
for (const d of humanDl) say(`- ${day(d.t)} ${d.asset} ${d.version} ${d.file}, ${where(netInfo(d.net))}, via ${d.via || '?'}${d.page_referrer ? `, from ${hostOf(d.page_referrer)}` : ''}`);
if (!humanDl.length) say('(none)');

say();
say('## AI assistants and agents');
// one caller is one visitor id; its client name comes from the MCP initialize call, which carries it
const clientOf = new Map();
for (const e of events) if (e.mcp_client && e.vid) clientOf.set(e.vid, e.mcp_client);
const callers = new Map();
for (const e of events.filter((x) => x.event === 'mcp_call' || x.event === 'api_search')) {
  const key = e.vid || `${e.agent}|${e.mcp_client || ''}`;
  if (!callers.has(key)) callers.set(key, { first: e.t, client: clientOf.get(e.vid) || e.mcp_client || e.agent, net: netInfo(e.net), calls: 0, tools: new Set(), queries: new Set(), kind: e.event });
  const c = callers.get(key);
  c.calls++;
  if (e.tool && !e.tool.startsWith('__')) c.tools.add(e.tool);
  if (e.query) c.queries.add(e.query);
}
// directory crawlers, registries and monitors connect and list the tools; users call them
const users = [...callers.values()].filter((c) => c.tools.size || c.queries.size).sort((a, b) => (a.first < b.first ? -1 : 1));
for (const c of users) {
  say(`- ${day(c.first)} ${c.client}, ${where(c.net)}: ${c.calls} ${c.kind === 'api_search' ? 'API' : 'MCP'} calls${c.tools.size ? `, tools ${[...c.tools].join(', ')}` : ''}${c.queries.size ? `; asked for: ${[...c.queries].slice(0, 15).join(', ')}` : ''}`);
}
if (!users.length) say('(none)');
const probes = [...callers.values()].filter((c) => !users.includes(c));
if (probes.length) say(`- and ${probes.length} probes that only connected or listed the tools: ${[...new Set(probes.map((c) => c.client))].slice(0, 20).join(', ')}`);

// ---- searches that find nothing: each distinct query asked again of the live search now
say();
say('## Searches that still find nothing');
const queries = new Map();
for (const e of events) {
  let q = (e.event === 'api_search' || e.event === 'mcp_call') && e.query;
  if (e.event === 'page_visit' && e.events) for (const m of e.events.matchAll(/search:([^;=]+)=\d+/g)) queries.set(m[1].trim().toLowerCase(), (queries.get(m[1].trim().toLowerCase()) || 0) + 1);
  if (q) queries.set(q.trim().toLowerCase(), (queries.get(q.trim().toLowerCase()) || 0) + 1);
}
const empty = [];
for (const [q, n] of queries) {
  try {
    const r = await (await fetch(`https://cozu.xyz/api/v1/search?q=${encodeURIComponent(q)}&limit=1`, { headers: { 'user-agent': UA } })).json();
    if (!r.count) empty.push(`${q} (${n}×)`);
  } catch { /* the search is down: skip */ }
}
say(empty.length ? empty.map((q) => `- ${q}`).join('\n') : '(none)');

// ---- Google: what people searched for when the site showed up (Search Console; its numbers lag two or three days)
say();
say('## Google search');
try {
  const token = execFileSync('gcloud', ['auth', 'application-default', 'print-access-token'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CLOUDSDK_CONFIG: process.env.COZU_GSC_CONFIG || join(homedir(), '.config', 'gcloud-cozu-gsc') },
  }).trim();
  const gsc = async (dimensions, rowLimit) => {
    const r = await fetch('https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Acozu.xyz/searchAnalytics/query', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-goog-user-project': 'cozu-a', 'content-type': 'application/json' },
      body: JSON.stringify({ startDate: since.toISOString().slice(0, 10), endDate: new Date().toISOString().slice(0, 10), dimensions, rowLimit }),
    });
    if (!r.ok) throw new Error(`Search Console: HTTP ${r.status}`);
    return (await r.json()).rows || [];
  };
  const [all] = await gsc([], 1);
  say(`- ${all?.clicks || 0} clicks from ${all?.impressions || 0} appearances in Google results (rare searches are hidden by Google)`);
  const pos = (r) => r.position.toFixed(0);
  const qp = (await gsc(['query', 'page'], 200)).sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
  for (const r of qp.slice(0, 20)) say(`  - "${r.keys[0]}" -> ${r.keys[1].replace('https://cozu.xyz', '') || '/'}: ${r.clicks} clicks, ${r.impressions} shown, position ${pos(r)}`);
  const pages = (await gsc(['page'], 200)).sort((a, b) => b.impressions - a.impressions);
  say(`- pages shown most: ${pages.slice(0, 10).map((r) => `${r.keys[0].replace('https://cozu.xyz', '') || '/'} (${r.impressions}, position ${pos(r)}${r.clicks ? `, ${r.clicks} clicks` : ''})`).join(', ') || '(none)'}`);
} catch (e) {
  say(`(no Search Console data: ${e.message.split('\n')[0].slice(0, 120)}; see the login at the top of this script)`);
}

say();
say('## Bots');
const tally = new Map();
for (const e of events.filter((x) => x.traffic === 'bot')) tally.set(e.agent, (tally.get(e.agent) || 0) + 1);
say([...tally].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([a, n]) => `${a} ${n}`).join(', ') || '(none)');
console.log(out.join('\n'));
