// The weekly visitors report as a PDF (report.js collects the data): a first page of headline numbers and charts,
// then the details. Plain PDF fonts (Helvetica), so text outside Latin-1 shows as "?".
import PDFDocument from 'pdfkit';
import { span, USE_KIND, usesNote, when, where } from './report.js';

const INK = '#0a0d14', MUTED = '#6b7280', FAINT = '#9ca3af', LINE = '#e5e7eb', TILE = '#f3f5f8', ACCENT = '#3d9be0', ACCENT2 = '#0a0d14';
const S = (s) => String(s ?? '').replace(/[^\n\x20-\x7e\xa0-\xff]+/g, '?');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function renderPdf(r) {
  const tookText = (took) => took.map((t) => `${t.asset} (${t.files.slice(0, 3).join(', ')}${t.files.length > 3 ? ', ...' : ''})`).join('; ');
  const doc = new PDFDocument({ size: 'A4', margins: { top: 46, bottom: 56, left: 46, right: 46 }, bufferPages: true, info: { Title: `Cozu visitors, ${span(r)}`, Author: 'Cozu' } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((ok) => doc.on('end', () => ok(Buffer.concat(chunks))));
  const L = doc.page.margins.left, W = doc.page.width - L - doc.page.margins.right;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  const need = (h) => { if (doc.y + h > bottom()) doc.addPage(); };
  const text = (s, x, y, o = {}) => doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size || 9).fillColor(o.color || INK)
    .text(S(s), x, y, { width: o.width, align: o.align || 'left', lineBreak: o.lineBreak !== false, characterSpacing: o.spacing || 0, ellipsis: o.ellipsis });
  const heading = (s, sub) => {
    need(60);
    doc.y += 14;
    text(s, L, doc.y, { bold: true, size: 13 });
    if (sub) text(sub, L, doc.y + 2, { size: 8.5, color: MUTED, width: W });
    doc.y += 8;
  };

  // ---- page 1: the week at a glance
  const c = r.counts, g = r.google, ix = r.index;
  text('COZU  |  WEEKLY VISITORS', L, 46, { size: 8.5, color: MUTED, bold: true, spacing: 1.2 });
  text(span(r), L, 62, { size: 24, bold: true });
  text("From Cozu's own counts and Google Search Console. A person is a browser on a home or mobile network that clicked, typed or tapped.", L, 94, { size: 8.5, color: MUTED, width: W });

  const delta = (a, b) => (b === undefined ? '' : a === b ? 'same as the week before' : `${a > b ? '+' : ''}${a - b} on the week before`);
  const tiles = [
    { n: c.people, label: 'people', sub: delta(c.people, c.prevPeople) },
    { n: c.humanDownloads, label: 'downloads by people', sub: delta(c.humanDownloads, c.prevHumanDownloads) },
    { n: r.agents.length, label: 'AI assistants', sub: `and agents; ${c.agentsThatTook} took files` },
    g.error ? { n: '-', label: 'Google clicks', sub: 'no Search Console data' }
      : { n: g.clicks, label: 'Google clicks', sub: `${g.impressions} shown${ix && !ix.error ? `; ${ix.indexed} of ${ix.total} pages indexed` : ''}` },
  ];
  const tw = (W - 3 * 10) / 4, ty = 122;
  tiles.forEach((t, i) => {
    const x = L + i * (tw + 10);
    doc.roundedRect(x, ty, tw, 74, 8).fill(TILE);
    text(String(t.n), x + 12, ty + 11, { size: 26, bold: true, width: tw - 24 });
    text(t.label, x + 12, ty + 44, { size: 8.5, bold: true, width: tw - 24 });
    text(t.sub, x + 12, ty + 57, { size: 7.5, color: MUTED, width: tw - 24, lineBreak: false, ellipsis: true });
  });
  doc.y = ty + 74;

  // bar chart: groups of up to two series, with value labels
  function bars(groups, series, h = 120) {
    need(h + 40);
    const top = doc.y + 6, base = top + h, max = Math.max(1, ...groups.flatMap((gr) => series.map((s) => gr[s.key])));
    const gw = W / groups.length, bw = Math.min(26, (gw - 14) / series.length);
    for (const v of new Set([max, max >= 4 ? Math.round(max / 2) : max])) {
      doc.moveTo(L, base - h * (v / max)).lineTo(L + W, base - h * (v / max)).lineWidth(0.5).strokeColor(LINE).stroke();
      text(String(v), L - 30, base - h * (v / max) - 4, { size: 7, color: FAINT, width: 26, align: 'right' });
    }
    doc.moveTo(L, base).lineTo(L + W, base).lineWidth(0.8).strokeColor(FAINT).stroke();
    groups.forEach((gr, i) => {
      const x0 = L + i * gw + (gw - bw * series.length - 3 * (series.length - 1)) / 2;
      series.forEach((s, k) => {
        const v = gr[s.key], bh = (v / max) * h, x = x0 + k * (bw + 3);
        if (v) doc.roundedRect(x, base - bh, bw, bh, Math.min(3, bh / 2)).fill(s.color);
        text(String(v), x - 4, base - bh - 11, { size: 7, color: v ? INK : FAINT, width: bw + 8, align: 'center' });
      });
      text(gr.label, L + i * gw, base + 5, { size: 7.5, color: MUTED, width: gw, align: 'center' });
    });
    let lx = L;
    for (const s of series) {
      doc.roundedRect(lx, base + 20, 8, 8, 2).fill(s.color);
      text(s.label, lx + 12, base + 20.5, { size: 7.5, color: MUTED, lineBreak: false });
      lx += 24 + doc.widthOfString(s.label);
    }
    doc.y = base + 34;
  }
  const dayLabel = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
  heading('Day by day');
  bars(r.daily.map((d) => ({ ...d, label: dayLabel(d.day) })), [{ key: 'people', label: 'people', color: ACCENT }, { key: 'downloads', label: 'downloads by people', color: ACCENT2 }], 96);
  if (r.weekly.length > 1) {
    heading('Week by week', 'Weeks start on Monday. The counts began on 15 Dec 2026.');
    bars(r.weekly.map((w) => ({ ...w, label: new Date(`${w.week}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) })),
      [{ key: 'people', label: 'people', color: ACCENT }, { key: 'downloads', label: 'downloads by people', color: ACCENT2 }], 80);
  }

  // two columns: how people arrived, and the searches that found nothing
  need(140);
  doc.y += 14;
  const colW = (W - 24) / 2, y0 = doc.y;
  text('How people arrived', L, y0, { bold: true, size: 13 });
  let y = y0 + 22;
  const maxSrc = Math.max(1, ...r.sources.map((s) => s[1]));
  for (const [name, n] of r.sources.slice(0, 8)) {
    text(name, L, y, { size: 8.5, width: 110, lineBreak: false, ellipsis: true });
    doc.roundedRect(L + 116, y + 1, Math.max(2, (colW - 150) * (n / maxSrc)), 8, 2).fill(ACCENT);
    text(String(n), L + colW - 26, y, { size: 8.5, width: 26, align: 'right' });
    y += 15;
  }
  if (!r.sources.length) text('No people this week.', L, y, { size: 8.5, color: MUTED });
  const x2 = L + colW + 24;
  text('Searches that found nothing', x2, y0, { bold: true, size: 13 });
  text('Asked on the site, the API or the MCP server, and still empty today. Candidates for the build list.', x2, y0 + 18, { size: 8, color: MUTED, width: colW });
  let y2 = doc.y + 6;
  for (const s of r.emptySearches.slice(0, 12)) {
    text(`${s.q}${s.n > 1 ? `  (${s.n}x)` : ''}`, x2, y2, { size: 8.5, width: colW, lineBreak: false, ellipsis: true });
    y2 += 13;
  }
  if (!r.emptySearches.length) text('None.', x2, y2, { size: 8.5, color: MUTED });
  doc.y = Math.max(y, y2) + 4;

  // ---- the details
  function table(cols, rows) {
    const pad = 4;
    const head = () => {
      need(30);
      let x = L;
      const hy = doc.y;
      for (const col of cols) { text(col.label.toUpperCase(), x, hy, { size: 7, bold: true, color: MUTED, width: col.w - 6, spacing: 0.6, lineBreak: false }); x += col.w; }
      doc.y = hy + 12;
      doc.moveTo(L, doc.y).lineTo(L + W, doc.y).lineWidth(0.8).strokeColor(FAINT).stroke();
    };
    // keep the header with the first row
    if (rows.length) {
      doc.font('Helvetica').fontSize(8.5);
      need(Math.min(300, Math.max(...cols.map((col) => doc.heightOfString(S(rows[0][col.key]), { width: col.w - 6 })))) + pad * 2 + 30);
    }
    head();
    for (const row of rows) {
      doc.font('Helvetica').fontSize(8.5);
      const h = Math.max(...cols.map((col) => doc.heightOfString(S(row[col.key]), { width: col.w - 6 }))) + pad * 2;
      if (doc.y + h > bottom()) { doc.addPage(); head(); }
      const top = doc.y;
      let x = L;
      for (const col of cols) { text(row[col.key], x, top + pad, { size: 8.5, width: col.w - 6, color: col.muted ? MUTED : INK }); x += col.w; }
      doc.y = top + h;
      doc.moveTo(L, doc.y).lineTo(L + W, doc.y).lineWidth(0.5).strokeColor(LINE).stroke();
    }
    if (!rows.length) { text('None this week.', L, doc.y + 4, { size: 8.5, color: MUTED }); doc.y += 6; }
  }

  doc.addPage();
  text('The details', L, doc.y, { size: 20, bold: true });
  heading('People', `${plural(c.people, 'person', 'people')}, ${plural(c.pageViews, 'page view')}.${c.own ? ` Your own visits (${c.own}) are left out.` : ''}`);
  table([
    { key: 'when', label: 'First seen', w: 62, muted: true },
    { key: 'who', label: 'Network', w: 118 },
    { key: 'from', label: 'Came from', w: 70 },
    { key: 'did', label: 'Pages (seconds in view) and downloads', w: W - 250 },
  ], r.people.map((p) => ({
    when: when(p.first), who: `${where(p.net)}, ${p.browser} on ${p.device}`, from: p.from,
    did: [...p.views.map((v) => `${v.path} (${v.seconds}s${v.events ? `: ${v.events.replace(/;/g, ',')}` : ''})`), ...p.downloads.map((d) => `downloaded ${d.file}`)].join('\n'),
  })));

  heading('AI assistants and agents', `Callers that searched or used the tools. ${plural(r.probes.count, 'directory probe')} only connected or listed the tools.`);
  table([
    { key: 'when', label: 'First call', w: 62, muted: true },
    { key: 'client', label: 'Client', w: 100 },
    { key: 'who', label: 'Network', w: 110 },
    { key: 'what', label: 'Calls and what it asked for', w: W - 272 },
  ], r.agents.map((a) => ({
    when: when(a.first), client: a.client, who: where(a.net),
    what: `${a.calls} ${a.kind} calls${a.tools.length ? ` (${a.tools.join(', ')})` : ''}${a.queries.length ? `: ${a.queries.slice(0, 12).join(', ')}` : ''}`
      + `${a.lookups.length ? `\nlooked up ${a.lookups.slice(0, 10).join(', ')}` : ''}\n${a.took.length ? `took ${tookText(a.took)}` : 'took no files'}`,
  })));

  if (r.otherScripts.length) {
    heading('Scripts that took files', 'Downloads by programs that did not search or look anything up first: crawlers, pipelines and agents using links they already had.');
    table([
      { key: 'when', label: 'First file', w: 62, muted: true },
      { key: 'client', label: 'Program', w: 80 },
      { key: 'who', label: 'Network', w: 130 },
      { key: 'what', label: 'Files', w: W - 272 },
    ], r.otherScripts.map((x) => ({ when: when(x.first), client: x.client, who: where(x.net), what: `${x.downloads}: ${tookText(x.took)}` })));
  }

  heading('Assets this week', `Page views and model downloads by people; agents that looked an asset up or took its files, and the models agents and scripts took; Google appearances and index state. ${plural(r.catalogSize - r.assets.length, 'other asset')} had none of these.`);
  table([
    { key: 'asset', label: 'Asset', w: 150 },
    { key: 'people', label: 'Views, downloads', w: 100 },
    { key: 'agents', label: 'Agents, models', w: 95 },
    { key: 'google', label: 'Google: shown, index', w: W - 345 },
  ], r.assets.map((a) => ({
    asset: `${a.title}${a.isNew ? '  (new)' : ''}`, people: `${a.views}, ${a.peopleDownloads}`, agents: `${a.agents}, ${a.agentDownloads}`,
    google: `${a.shown}, ${a.index ? (a.index.indexed ? 'indexed' : a.index.state) : '-'}`,
  })));

  const u = r.uses;
  if (u) {
    heading('Projects using the models', u.error ? `No data: ${u.error}` : `${u.list.length ? '' : 'None found yet. '}${usesNote(u)}`);
    if (u.list?.length) table([
      { key: 'project', label: 'Project', w: 190 },
      { key: 'how', label: 'How we know', w: 110, muted: true },
      { key: 'what', label: 'What', w: W - 300 },
    ], u.list.slice(0, 30).map((x) => ({ project: `${x.repo}${x.isNew ? '  (new)' : ''}`, how: USE_KIND[x.kind], what: x.details.slice(0, 6).join(', ') })));
  }

  heading('Searches that still find nothing', `Every search since the counts began on 15 Dec 2026, asked again of the live search today. Where the words alone find something, the search missed what we have; where they find nothing, we have nothing like it.`);
  table([
    { key: 'q', label: 'Search', w: 150 },
    { key: 'asked', label: 'Asked', w: 110, muted: true },
    { key: 'near', label: 'The words alone find', w: W - 260 },
  ], r.unmet.slice(0, 30).map((x) => ({
    q: x.q, asked: `${x.n}x by ${plural(x.who, 'caller')} (${x.via.join(', ')}), first ${when(x.first)}`,
    near: x.near?.length ? x.near.map((n) => `${n.word}: ${n.title}${n.count > 1 ? ` and ${n.count - 1} more` : ''}`).join('\n') : 'nothing like it',
  })));
  if (r.answered.length) {
    need(40);
    doc.y += 8;
    text(`Answered by assets published since they were asked: ${r.answered.map((a) => `${a.q} (${a.by.join(', ')})`).join('; ')}.`, L, doc.y, { size: 8.5, color: MUTED, width: W });
  }

  heading('Google search', g.error ? `No data: ${g.error}` : `${plural(g.clicks, 'click')} from ${plural(g.impressions, 'appearance')}. Google hides rare searches, and its numbers lag two or three days.`);
  if (!g.error) {
    table([
      { key: 'q', label: 'Search', w: 150 },
      { key: 'page', label: 'Page shown', w: 160, muted: true },
      { key: 'clicks', label: 'Clicks', w: 50 },
      { key: 'shown', label: 'Shown', w: 50 },
      { key: 'pos', label: 'Position', w: W - 410 },
    ], g.queries.slice(0, 25).map((q) => ({ q: q.q, page: q.page, clicks: q.clicks, shown: q.impressions, pos: q.position.toFixed(0) })));
    need(40);
    doc.y += 8;
    text(`Pages shown most: ${g.pages.slice(0, 12).map((p) => `${p.page} (${p.impressions}, position ${p.position.toFixed(0)})`).join(', ') || 'none'}.`, L, doc.y, { size: 8.5, color: MUTED, width: W });
  }

  if (ix) {
    heading('Google index', ix.error ? `No data: ${ix.error}` : `Google has indexed ${ix.indexed} of the sitemap's ${ix.total} pages. `
      + ix.sitemaps.map((m) => `It last read ${m.path} on ${m.read ? when(m.read) : 'never'} (${plural(m.listed, 'page')} listed${m.errors ? `, ${plural(m.errors, 'error')}` : ''}).`).join(' '));
    if (!ix.error) table([
      { key: 'state', label: 'State', w: 150 },
      { key: 'n', label: 'Pages', w: 40 },
      { key: 'pages', label: 'Which', w: W - 190, muted: true },
    ], ix.byState.map((x) => ({ state: x.state, n: x.pages.length, pages: x.indexed ? '' : x.pages.map((p) => p.replace(/^\/assets\//, '')).join(', ') })));
  }

  heading('Downloads and bots');
  text(`Downloads: ${c.humanDownloads} by people, ${c.crawlerDownloads} by browsers that never clicked (crawlers running the page), ${c.agentDownloads} by agents and scripts, ${c.botDownloads} by bots. `
    + `Busiest bots: ${r.bots.map((b) => `${b.agent} ${b.n}`).join(', ') || 'none'}.`, L, doc.y, { size: 8.5, width: W });

  // footers
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const m = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    text(`Cozu weekly visitors  |  ${span(r)}  |  page ${i + 1} of ${range.count}`, L, doc.page.height - 34, { size: 7, color: FAINT, width: W, align: 'center' });
    doc.page.margins.bottom = m;
  }
  doc.end();
  return done;
}
