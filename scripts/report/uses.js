// Public projects that use Cozu models, for the visitors report: what GitHub's code search can see, and what people
// showed us through the "Made with Cozu" form. Three ways to find a project:
//   credit  a file that names cozu.xyz or the model storage, which is what the credit line does
//   copy    a repository holding one of our files: found by file name, then proved by its exact size and SHA-256
//   shown   an issue opened with the form (label made-with-cozu)
// It sees public GitHub repositories only: not private ones, finished games, or models that were changed or exported
// again. Code search allows 10 requests a minute, so a full run takes about five minutes.
import { createHash } from 'node:crypto';

const OWN = 'y0av/';
const FORM_REPO = 'y0av/cozu';
const LISTING = /mcp|registry|awesome|public-?apis|catalog|director(y|ies)|toolsets?|openapi/i;   // lists of tools, not projects
const GAP = 6500;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * @param gh       async (path, { raw }) => parsed JSON, or a Buffer with raw; throws an Error with .status
 * @param catalog  the site's /api/v1/assets.json list
 * @param wanted   ids of the assets to look for by file name, most taken first
 * @param known    { "<kind>:<repo>": first seen (ms) } from earlier runs; new finds are added to it
 */
export async function findUses({ gh, catalog, wanted, known, now = Date.now(), maxNames = 30, maxRepos = 200, log = () => {} }) {
  let last = 0, failed = 0;
  async function code(q) {
    for (let attempt = 0; ; attempt++) {
      await sleep(Math.max(0, last + GAP - Date.now()));
      last = Date.now();
      try { return (await gh(`search/code?per_page=100&q=${encodeURIComponent(q)}`)).items || []; } catch (e) {
        if (attempt || ![403, 429].includes(e.status)) { failed++; log(`search ${q}: ${e.message}`); return []; }
        await sleep(61e3);
      }
    }
  }
  const uses = new Map();
  const add = (kind, repo, detail) => {
    if (repo.toLowerCase().startsWith(OWN)) return;
    const key = `${kind}:${repo}`;
    if (!uses.has(key)) uses.set(key, { kind, repo, url: `https://github.com/${repo}`, details: [] });
    const d = uses.get(key).details;
    if (!d.includes(detail)) d.push(detail);
  };

  // credits and links
  const listings = new Set();
  for (const q of ['"cozu.xyz"', '"cozu-a.firebasestorage.app"']) {
    for (const it of await code(q)) {
      const repo = it.repository.full_name;
      // code search splits words at dots, so the text itself has to hold the address
      const body = await gh(`repos/${repo}/contents/${it.path.split('/').map(encodeURIComponent).join('/')}`, { raw: true }).then((b) => b.toString('utf8')).catch(() => '');
      if (!/(^|[^a-z0-9-])cozu\.xyz|cozu-a\.firebasestorage\.app/i.test(body)) continue;
      // a link to a model's page or files is a use; the bare address in a list of tools is a listing
      if (!/cozu\.xyz\/(assets|dl)\/[a-z0-9]|cozu-a\.firebasestorage\.app/i.test(body) && LISTING.test(`${repo}/${it.path}`)) { if (!repo.toLowerCase().startsWith(OWN)) listings.add(repo); continue; }
      add('credit', repo, it.path);
    }
  }

  // copies: candidates by file name, proved by size and hash
  const bySize = new Map(), byHash = new Map(), names = new Set();
  for (const a of catalog) for (const f of a.files || []) {
    if (!/\.(glb|fbx|zip)$/i.test(f.path)) continue;
    const rec = { asset: a.id, file: f.path.split('/').pop(), sha256: f.sha256 };
    names.add(rec.file.toLowerCase());
    byHash.set(f.sha256, rec);
    bySize.set(f.bytes, [...(bySize.get(f.bytes) || []), rec]);
  }
  const candidates = new Set();
  const searched = wanted.slice(0, maxNames);
  for (const id of searched) for (const it of await code(`"${id.replace(/-/g, '_')}.glb"`)) if (!it.repository.full_name.toLowerCase().startsWith(OWN)) candidates.add(it.repository.full_name);
  const repos = [...candidates].slice(0, maxRepos);
  let next = 0, unread = 0;
  const sha256 = (b) => createHash('sha256').update(b).digest('hex');
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < repos.length) {
      const repo = repos[next++];
      const tree = await gh(`repos/${repo}/git/trees/HEAD?recursive=1`).catch(() => null);
      if (!tree) { unread++; continue; }
      for (const t of (tree.tree || []).filter((x) => x.type === 'blob')) {
        const name = t.path.split('/').pop().toLowerCase();
        const sameSize = bySize.get(t.size);
        // a file kept in Git LFS shows as a pointer of about 130 bytes that holds the real file's SHA-256
        const pointer = t.size > 100 && t.size < 200 && names.has(name);
        if (!sameSize && !pointer) continue;
        const body = await gh(`repos/${repo}/git/blobs/${t.sha}`, { raw: true }).catch(() => null);
        if (!body) continue;
        const hit = byHash.get(pointer ? (body.toString('utf8').match(/oid sha256:([0-9a-f]{64})/) || [])[1] : sha256(body));
        if (hit) add('copy', repo, `${hit.asset} (${t.path})`);
      }
    }
  }));

  // what people showed us
  const shown = await gh(`repos/${FORM_REPO}/issues?labels=made-with-cozu&state=all&per_page=50`).catch((e) => { failed++; log(`form: ${e.message}`); return []; });
  for (const i of shown) uses.set(`shown:${i.number}`, { kind: 'shown', repo: i.title, url: i.html_url, details: [`from ${i.user?.login || 'someone'}`] });

  const list = [...uses].map(([key, u]) => {
    const isNew = !known[key];
    known[key] ||= now;
    return { ...u, isNew, first: known[key] };
  }).sort((a, b) => b.first - a.first);
  return { list, listings: [...listings], names: searched.length, repos: repos.length, found: candidates.size, unread, failed };
}
