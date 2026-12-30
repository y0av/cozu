// Who used cozu.xyz: the visitors report (scripts/report/report.js) for the last days, printed as text, written as
// a PDF (scripts/report/report-pdf.js), or sent to Telegram as that PDF with a few lines of summary.
//
//   node scripts/visitors.mjs [days=7] [--week] [--pdf report.pdf] [--telegram] [--no-index] [--no-uses]
//
// --week reports the last full week, Monday to Sunday in Israel time. --telegram sends the PDF to the chat in
// COZU_TELEGRAM_CHAT with the bot whose TELEGRAM_BOT_TOKEN is in the environment or in the env file named by
// COZU_TELEGRAM_ENV (default ~/telegram-claude-bot/.env). The build server runs `--week --telegram` from cron every
// Monday at 08:00. The PDF layout needs pdfkit: `npm ci` in scripts/report once.
//
// Reads Cozu's own counts from the cozu-events log bucket through its linked BigQuery dataset, so it needs gcloud
// signed in with read access to the project. Networks come from iptoasn.com's free database (cached for a week in
// ~/.cache/cozu). COZU_OWN_ASNS (AS numbers, comma separated) marks the operator's own networks: their visits are
// counted apart. Google search terms come from Search Console, which needs its own read-only login, kept in a
// separate gcloud config folder so the main login is untouched (COZU_GSC_CONFIG overrides the folder). The same
// login asks Google which of the sitemap's pages it has indexed, one URL Inspection call per page; --no-index skips it:
//   CLOUDSDK_CONFIG=~/.config/gcloud-cozu-gsc gcloud auth application-default login \
//     --scopes=https://www.googleapis.com/auth/webmasters.readonly,https://www.googleapis.com/auth/cloud-platform
// Public projects that use the models (scripts/report/uses.js) come from GitHub's search through the signed-in gh
// command, in about five minutes; --no-uses skips them. ~/.cache/cozu/uses.json remembers what was reported before.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { collect, fetchAsnDb, lastWeekEnd, span, summary, USE_KIND, usesNote, when, where } from './report/report.js';
import { findUses } from './report/uses.js';

const args = process.argv.slice(2);
const days = Number(args.find((a) => /^\d+$/.test(a)) || 7);
const pdfAt = args.indexOf('--pdf');
const until = args.includes('--week') ? lastWeekEnd() : Date.now();
const ownAsns = new Set((process.env.COZU_OWN_ASNS || '').split(',').map((s) => s.trim().replace(/^AS/i, '')).filter(Boolean));

const gtoken = (cmd, env) => execFileSync('gcloud', cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } }).trim();
const token = gtoken(['auth', 'print-access-token']);
let gscToken = null;
try {
  gscToken = gtoken(['auth', 'application-default', 'print-access-token'], { CLOUDSDK_CONFIG: process.env.COZU_GSC_CONFIG || join(homedir(), '.config', 'gcloud-cozu-gsc') });
} catch { /* no Search Console login: the report says so */ }

const cacheDir = join(homedir(), '.cache', 'cozu'), dbFile = join(cacheDir, 'ip2asn-combined.tsv.gz');
if (!existsSync(dbFile) || Date.now() - statSync(dbFile).mtimeMs > 7 * 864e5) {
  mkdirSync(cacheDir, { recursive: true });
  try { writeFileSync(dbFile, await fetchAsnDb()); } catch (e) { if (!existsSync(dbFile)) console.error(`${e.message}: networks unknown`); }
}
const r = await collect({ token, gscToken, asnDb: existsSync(dbFile) ? readFileSync(dbFile) : null, days: args.includes('--week') ? 7 : days, until, ownAsns, inspect: !args.includes('--no-index') });

if (!args.includes('--no-uses')) {
  const gh = (path, { raw } = {}) => new Promise((ok, fail) => execFile('gh', ['api', path, ...(raw ? ['-H', 'Accept: application/vnd.github.raw'] : [])],
    { encoding: 'buffer', maxBuffer: 256e6, timeout: 120e3 }, (e, out, err) => {
      if (e) return fail(Object.assign(new Error(err.toString().trim().split('\n').pop() || e.message), { status: Number((err.toString().match(/HTTP (\d{3})/) || [])[1]) || 0 }));
      try { ok(raw ? out : JSON.parse(out)); } catch (x) { fail(x); }
    }));
  const usesFile = join(cacheDir, 'uses.json');
  const known = existsSync(usesFile) ? JSON.parse(readFileSync(usesFile, 'utf8')) : {};
  // look for the files of what was taken this week first, then of everything else that has been popular
  const wanted = [...new Set([...r.assets].sort((a, b) => b.agentDownloads + b.peopleDownloads - a.agentDownloads - a.peopleDownloads).map((a) => a.id))];
  try {
    r.uses = await findUses({ gh, catalog: r.catalog, wanted, known, maxNames: Number(process.env.COZU_USES_NAMES) || 30, log: (m) => console.error(m) });
    // only the weekly send marks finds as reported, so a look in between does not use up "new"
    if (args.includes('--telegram')) { mkdirSync(cacheDir, { recursive: true }); writeFileSync(usesFile, JSON.stringify(known, null, 1)); }
  } catch (e) { r.uses = { error: e.message }; }
}

if (pdfAt >= 0 || args.includes('--telegram')) {
  const { renderPdf } = await import('./report/report-pdf.js');
  const pdf = await renderPdf(r);
  if (pdfAt >= 0) { writeFileSync(args[pdfAt + 1] || 'visitors.pdf', pdf); console.log(`wrote ${args[pdfAt + 1] || 'visitors.pdf'}`); }
  if (args.includes('--telegram')) await telegram(pdf);
  process.exit(0);
}

/** Send the PDF with the summary as its caption. The token is read here and never printed. */
async function telegram(pdf) {
  const chat = process.env.COZU_TELEGRAM_CHAT;
  let tok = process.env.TELEGRAM_BOT_TOKEN;
  const envFile = process.env.COZU_TELEGRAM_ENV || join(homedir(), 'telegram-claude-bot', '.env');
  if (!tok && existsSync(envFile)) tok = (readFileSync(envFile, 'utf8').match(/^TELEGRAM_BOT_TOKEN=["']?([^"'\r\n]+)/m) || [])[1];
  if (!chat || !tok) throw new Error('Telegram: set COZU_TELEGRAM_CHAT, and TELEGRAM_BOT_TOKEN or its env file');
  const form = new FormData();
  form.append('chat_id', chat);
  form.append('caption', summary(r));
  form.append('document', new Blob([pdf], { type: 'application/pdf' }), `cozu-visitors-${new Date(r.until - 864e5).toISOString().slice(0, 10)}.pdf`);
  const res = await fetch(`https://api.telegram.org/bot${tok}/sendDocument`, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`Telegram answered HTTP ${res.status}`);
  console.log(`${new Date().toISOString()} sent the report for ${span(r)} to Telegram`);
}

const c = r.counts, out = [];
const say = (s = '') => out.push(s);
say(`# Cozu visitors, ${span(r)}`);
if (!r.firstNote || r.firstNote > r.since) say(`(visit notes start ${r.firstNote ? new Date(r.firstNote).toISOString().slice(0, 10) : 'with the next visit'}: earlier people are only in Google Analytics)`);
say();
say(`- ${c.people} people (browsers on home or mobile networks that clicked, typed or tapped; ${c.prevPeople} the week before), ${c.pageViews} page views`);
say(`- ${c.humanDownloads} downloads by people; ${c.crawlerDownloads} by browsers that never clicked (crawlers running the page), ${c.agentDownloads} by agents and scripts, ${c.botDownloads} by bots`);
say(`- ${r.agents.length} AI assistants and agents used the tools (${c.toolCalls} tool calls); ${r.probes.count} probes only connected`);
if (c.own) say(`- ${c.own} visitors on your own networks, left out`);
say(`- arrived from: ${r.sources.map(([s, n]) => `${s} ${n}`).join(', ') || '(nobody)'}`);
say();
say('## People');
for (const p of r.people) {
  say(`- ${when(p.first)} ${where(p.net)}, ${p.browser} on ${p.device}, from ${p.from}`);
  for (const v of p.views) say(`  - ${v.path} ${v.seconds}s, scrolled ${v.scroll}%${v.events ? `: ${v.events}` : ''}`);
  for (const d of p.downloads) say(`  - downloaded ${d.asset} ${d.version} ${d.file}`);
}
if (!r.people.length) say('(none)');
say();
say('## AI assistants and agents');
const tookText = (took) => took.map((t) => `${t.asset} (${t.files.slice(0, 4).join(', ')}${t.files.length > 4 ? ', ...' : ''})`).join('; ');
for (const a of r.agents) {
  say(`- ${when(a.first)} ${a.client}, ${where(a.net)}: ${a.calls} ${a.kind} calls${a.tools.length ? `, tools ${a.tools.join(', ')}` : ''}${a.queries.length ? `; asked for: ${a.queries.slice(0, 15).join(', ')}` : ''}${a.lookups.length ? `; looked up: ${a.lookups.slice(0, 10).join(', ')}` : ''}`);
  say(`  - ${a.took.length ? `took ${tookText(a.took)}` : 'took no files'}`);
}
if (!r.agents.length) say('(none)');
if (r.probes.count) say(`- and ${r.probes.count} probes that only connected or listed the tools: ${r.probes.names.slice(0, 20).join(', ')}`);
if (r.otherScripts.length) {
  say('- scripts that took files without searching or looking up first:');
  for (const s of r.otherScripts) say(`  - ${when(s.first)} ${s.client}, ${where(s.net)}: ${s.downloads} files: ${tookText(s.took)}`);
}
say();
say('## Assets this week');
say(`(people's page views and model downloads, agents that looked an asset up or took its files, models agents and scripts took, Google appearances and index state; ${r.catalogSize - r.assets.length} other assets had none of these)`);
for (const a of r.assets) say(`- ${a.id}${a.isNew ? ' (new)' : ''}: ${a.views} views, ${a.peopleDownloads} downloads by people, ${a.agents} agents, ${a.agentDownloads} models to agents and scripts, ${a.shown} Google appearances${a.index ? `, ${a.index.indexed ? 'indexed' : a.index.state}` : ''}`);
if (!r.assets.length) say('(none)');
say();
say('## Projects using the models');
const u = r.uses;
if (!u) say('(not checked: --no-uses)');
else if (u.error) say(`(no data: ${u.error})`);
else {
  for (const x of u.list) say(`- ${x.isNew ? 'NEW ' : ''}${USE_KIND[x.kind]}: ${x.repo} ${x.url}: ${x.details.slice(0, 6).join(', ')}`);
  if (!u.list.length) say('(none found)');
  say(`- ${usesNote(u)}`);
}
say();
say('## Searches that still find nothing');
say(r.emptySearches.map((s) => `- ${s.q} (${s.n}x)`).join('\n') || '(none this week)');
say();
say('## All searches that still find nothing, since the counts began');
for (const s of r.unmet.slice(0, 30)) say(`- ${s.q}: ${s.n}x by ${s.who} ${s.who === 1 ? 'caller' : 'callers'} (${s.via.join(', ')}), first ${when(s.first)}${s.near?.length ? `; the words alone find: ${s.near.map((n) => `${n.word} -> ${n.title}${n.count > 1 ? ` and ${n.count - 1} more` : ''}`).join('; ')}` : '; nothing like it'}`);
if (!r.unmet.length) say('(none)');
if (r.answered.length) {
  say();
  say('## Searches answered by assets published since they were asked');
  for (const a of r.answered) say(`- ${a.q} (${a.n}x, first ${when(a.first)}): ${a.by.join(', ')}`);
}
say();
say('## Google search');
const g = r.google;
if (g.error) say(`(no Search Console data: ${g.error})`);
else {
  say(`- ${g.clicks} clicks from ${g.impressions} appearances (rare searches are hidden by Google; numbers lag two or three days)`);
  for (const q of g.queries.slice(0, 20)) say(`  - "${q.q}" -> ${q.page}: ${q.clicks} clicks, ${q.impressions} shown, position ${q.position.toFixed(0)}`);
  say(`- pages shown most: ${g.pages.slice(0, 10).map((p) => `${p.page} (${p.impressions}, position ${p.position.toFixed(0)}${p.clicks ? `, ${p.clicks} clicks` : ''})`).join(', ') || '(none)'}`);
}
say();
say('## Google index');
const ix = r.index;
if (!ix) say('(not checked: --no-index)');
else if (ix.error) say(`(no data: ${ix.error})`);
else {
  say(`- Google has indexed ${ix.indexed} of the sitemap's ${ix.total} pages`);
  for (const m of ix.sitemaps) say(`- Google last read ${m.path} ${m.read ? when(m.read) : 'never'} (${m.listed} pages listed${m.errors || m.warnings ? `, ${m.errors} errors, ${m.warnings} warnings` : ''})`);
  for (const s of ix.byState) say(`- ${s.state}: ${s.pages.length}${s.indexed ? '' : `: ${s.pages.slice(0, 40).join(', ')}${s.pages.length > 40 ? ', ...' : ''}`}`);
}
say();
say('## Bots');
say(r.bots.map((b) => `${b.agent} ${b.n}`).join(', ') || '(none)');
console.log(out.join('\n'));
