/* Hybrid Hub editor service: a Cloudflare Worker (free plan) that the on-page editor runs on.

   - Cloudflare Access sits in front of it, so only the owners' email addresses can open it (they log in with
     a code sent to their email). This Worker checks Access's signed login on every request as well.
   - GET  /api/content  reads the content files (content/*.json) from GitHub.
   - POST /api/publish  saves changed content files and new photos to GitHub as one commit. The site then
     republishes itself (about a minute), exactly as it does after a Pages CMS save.
   - GET  /stats        the website stats dashboard; GET /api/stats gives it the numbers (stats.js).
   - Form sends shown on /stats are recorded by the separate forms-worker (no login needed there).
   - Anything else is passed through from the live site, so the editor and the site's styles come from there.

   The GitHub token is a Worker secret, never in the site's code. See README.md in this folder to set it up. */

import { getStats } from './stats.js';
import { formStats } from './forms.js';

const CONTENT_FILE = /^content\/(?:[a-z][a-z0-9_-]*|pages\/[a-z0-9][a-z0-9-]*)\.json$/;
const PHOTO_FILE = /^images\/uploads\/[a-z0-9][a-z0-9._-]*\.(?:jpe?g|png|webp)$/;
// Files the editor must never change (technical settings stay in Pages CMS).
const LOCKED = new Set(['content/settings.json']);
const MAX_JSON = 512 * 1024, MAX_PHOTO = 8 * 1024 * 1024, MAX_CHANGES = 60;

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (e) {
      console.error(e && e.stack || e);
      return json({ error: friendlyError(e) }, 500);
    }
  },
};

// Say what actually failed, so the owners (and whoever helps them) can fix it. Never includes the token.
function friendlyError(e) {
  const m = String(e && e.message || '');
  const gh = /^GitHub (\w+) (\S+): (\d+) ?(.*)$/s.exec(m);
  if (!gh) return 'Something went wrong in the editor service. Try again in a minute. (' + m.slice(0, 160) + ')';
  const status = Number(gh[3]);
  let reason = '';
  try { reason = JSON.parse(gh[4]).message || ''; } catch (x) { reason = gh[4]; }
  const detail = ` (GitHub ${status}${reason ? ': ' + String(reason).slice(0, 120) : ''})`;
  if (status === 401) return "The editor's GitHub key has expired or is wrong, so nothing was saved. It needs a new key in Cloudflare." + detail;
  if (status === 403 || status === 404) return "The editor's GitHub key isn't allowed to save to the website, so nothing was saved. The key needs Contents: Read and write on the HybridHub repository." + detail;
  return 'GitHub refused the save, so nothing was published. Try again in a minute.' + detail;
}

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  for (const k of ['GITHUB_TOKEN', 'GITHUB_REPO', 'SITE_ORIGIN', 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD']) {
    if (!env[k]) return json({ error: `The editor isn't set up yet (${k} is missing). See editor-worker/README.md.` }, 503);
  }
  const user = await checkLogin(request, env);
  if (!user) return json({ error: "You're not logged in as one of the website's editors." }, 403);

  if (url.pathname === '/api/content' && request.method === 'GET') return getContent(env, user);
  if (url.pathname === '/api/publish' && request.method === 'POST') {
    // Only the editor page itself may publish (not another website the person has open).
    const origin = request.headers.get('Origin');
    if (origin !== url.origin || !/^application\/json\b/.test(request.headers.get('Content-Type') || '')) {
      return json({ error: 'Publishing only works from the editor page.' }, 403);
    }
    return publish(request, env, user);
  }
  if (url.pathname === '/api/stats' && request.method === 'GET') {
    const out = await getStats(request, env, ctx);
    if (out.status === 200) out.body = Object.assign({}, out.body, { forms: await formStats(env, out.body.filters.from, out.body.filters.to) });
    return json(out.body, out.status);
  }
  if (url.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
  if (url.pathname === '/stats' || url.pathname === '/stats/') return passThrough(new URL('/_stats/index.html', url), env);
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Not allowed' }, 405);
  return passThrough(url, env);
}

/* ---------- login (Cloudflare Access) ---------- */
let certCache = { at: 0, keys: [] };
async function accessKeys(env, fresh) {
  if (!fresh && Date.now() - certCache.at < 3600e3 && certCache.keys.length) return certCache.keys;
  const res = await fetch(env.ACCESS_TEAM_DOMAIN.replace(/\/+$/, '') + '/cdn-cgi/access/certs');
  if (!res.ok) throw new Error('Could not read Access certs: ' + res.status);
  certCache = { at: Date.now(), keys: (await res.json()).keys || [] };
  return certCache.keys;
}
const b64urlBytes = (s) => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
};
const b64urlJSON = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

// Returns the logged-in email address, or null. Checks Access's signed token, not just a header.
async function checkLogin(request, env) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try { header = b64urlJSON(parts[0]); payload = b64urlJSON(parts[1]); } catch (e) { return null; }
  if (header.alg !== 'RS256') return null;
  let jwk = (await accessKeys(env)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await accessKeys(env, true)).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  const now = Date.now() / 1000;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) return null;
  if (payload.iss && payload.iss.replace(/\/+$/, '') !== env.ACCESS_TEAM_DOMAIN.replace(/\/+$/, '')) return null;
  if (!payload.exp || payload.exp < now - 30 || (payload.nbf && payload.nbf > now + 30)) return null;
  const email = String(payload.email || '').toLowerCase();
  if (!email) return null;
  // Optional second list, on top of the Access policy.
  const allowed = String(env.EDITORS || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (allowed.length && !allowed.includes(email)) return null;
  return email;
}

/* ---------- GitHub ---------- */
function gh(env, path, init) {
  const api = (env.GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
  return fetch(`${api}/repos/${env.GITHUB_REPO}${path}`, Object.assign({}, init, {
    headers: Object.assign({
      Authorization: 'Bearer ' + env.GITHUB_TOKEN,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'hybridhub-editor',
    }, init && init.body ? { 'Content-Type': 'application/json' } : {}, (init && init.headers) || {}),
  }));
}
async function ghJSON(env, path, init) {
  const res = await gh(env, path, init);
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`GitHub ${init && init.method || 'GET'} ${path}: ${res.status} ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}
const branch = (env) => env.GITHUB_BRANCH || 'main';

async function headState(env) {
  const ref = await ghJSON(env, `/git/ref/heads/${branch(env)}`);
  const commit = await ghJSON(env, `/git/commits/${ref.object.sha}`);
  const tree = await ghJSON(env, `/git/trees/${commit.tree.sha}?recursive=1`);
  const files = {};
  for (const e of tree.tree || []) if (e.type === 'blob') files[e.path] = e.sha;
  return { head: ref.object.sha, tree: commit.tree.sha, files };
}

async function getContent(env, user) {
  const st = await headState(env);
  const paths = Object.keys(st.files).filter((p) => CONTENT_FILE.test(p));
  const files = {};
  await Promise.all(paths.map(async (p) => {
    const blob = await ghJSON(env, `/git/blobs/${st.files[p]}`);
    files[p] = { sha: st.files[p], text: decodeBlob(blob) };
  }));
  return json({ head: st.head, user, files }, 200, { 'Cache-Control': 'no-store' });
}
function decodeBlob(blob) {
  if (blob.encoding !== 'base64') return blob.content;
  const bin = atob(String(blob.content).replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// Git's own id for a file, so the editor knows what it saved without asking GitHub again.
async function gitSha(bytes) {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head); all.set(bytes, head.length);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

function photoBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const webp = bin.slice(0, 4) === 'RIFF' && bin.slice(8, 12) === 'WEBP';
  return jpeg || png || webp ? bytes : null;
}

async function publish(request, env, user) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'That request was not readable.' }, 400); }
  const changes = Array.isArray(body && body.changes) ? body.changes : null;
  if (!changes || !changes.length) return json({ error: 'Nothing to publish.' }, 400);
  if (changes.length > MAX_CHANGES) return json({ error: 'Too many changes at once. Publish in smaller steps.' }, 400);

  // Check every change before touching GitHub.
  const seen = new Set();
  const prepared = [];
  for (const c of changes) {
    const p = String(c && c.path || '');
    if (seen.has(p)) return json({ error: `${p} appears twice.` }, 400);
    seen.add(p);
    if (CONTENT_FILE.test(p) && !LOCKED.has(p)) {
      if (c.delete) {
        if (!p.startsWith('content/pages/')) return json({ error: `${p} can't be deleted from the editor.` }, 400);
        prepared.push({ path: p, delete: true, sha: c.sha || null });
        continue;
      }
      const text = String(c.text == null ? '' : c.text);
      if (text.length > MAX_JSON) return json({ error: `${p} is too big.` }, 400);
      try { const o = JSON.parse(text); if (!o || typeof o !== 'object' || Array.isArray(o)) throw 0; } catch (e) { return json({ error: `${p} isn't valid.` }, 400); }
      const bytes = new TextEncoder().encode(text);
      prepared.push({ path: p, text, sha: c.sha || null, newSha: await gitSha(bytes) });
    } else if (PHOTO_FILE.test(p) && typeof c.base64 === 'string') {
      if (c.base64.length > MAX_PHOTO * 1.37) return json({ error: 'That photo is too big.' }, 400);
      let bytes;
      try { bytes = photoBytes(c.base64); } catch (e) { bytes = null; }
      if (!bytes) return json({ error: `${p} isn't a JPEG, PNG or WebP photo.` }, 400);
      prepared.push({ path: p, base64: c.base64, photo: true, newSha: await gitSha(bytes) });
    } else {
      return json({ error: `The editor can't change ${p || 'that file'}.` }, 400);
    }
  }

  const st = await headState(env);
  // If someone else saved one of these files since the editor loaded it, stop rather than overwrite them.
  for (const c of prepared) {
    if (c.photo) { if (st.files[c.path]) return json({ error: `A photo called ${c.path} already exists.`, path: c.path }, 409); continue; }
    if ((st.files[c.path] || null) !== (c.sha || null)) return json({ error: 'Changed elsewhere', path: c.path }, 409);
  }

  const tree = [];
  for (const c of prepared) {
    if (c.delete) tree.push({ path: c.path, mode: '100644', type: 'blob', sha: null });
    else if (c.photo) {
      const blob = await ghJSON(env, '/git/blobs', { method: 'POST', body: JSON.stringify({ content: c.base64, encoding: 'base64' }) });
      tree.push({ path: c.path, mode: '100644', type: 'blob', sha: blob.sha });
    } else tree.push({ path: c.path, mode: '100644', type: 'blob', content: c.text });
  }
  const newTree = await ghJSON(env, '/git/trees', { method: 'POST', body: JSON.stringify({ base_tree: st.tree, tree }) });
  const who = user.split('@')[0];
  const message = String(body.message || 'Website edit').replace(/[\r\n]+/g, ' ').slice(0, 120) + `\n\nPublished from the on-page editor by ${user}.`;
  const commit = await ghJSON(env, '/git/commits', {
    method: 'POST',
    body: JSON.stringify({ message, tree: newTree.sha, parents: [st.head], author: { name: `${who} (website editor)`, email: user } }),
  });
  const upd = await gh(env, `/git/refs/heads/${branch(env)}`, { method: 'PATCH', body: JSON.stringify({ sha: commit.sha, force: false }) });
  if (!upd.ok) {
    if (upd.status === 422) return json({ error: 'Changed elsewhere', path: '' }, 409);
    throw new Error('GitHub update ref: ' + upd.status + ' ' + (await upd.text()).slice(0, 200));
  }
  const files = {};
  for (const c of prepared) files[c.path] = c.delete ? null : c.newSha;
  return json({ ok: true, commit: commit.sha, files });
}

/* ---------- the site itself ---------- */
async function passThrough(url, env) {
  const path = url.pathname === '/' ? '/_edit/index.html' : url.pathname;
  const res = await fetch(env.SITE_ORIGIN.replace(/\/+$/, '') + path + url.search, { headers: { 'Cache-Control': 'no-cache' }, redirect: 'follow' });
  // Photos published a moment ago aren't on the site until it has rebuilt, so read them from GitHub meanwhile.
  if (res.status === 404 && PHOTO_FILE.test(path.slice(1))) {
    const raw = await gh(env, `/contents/${path.slice(1)}?ref=${branch(env)}`, { headers: { Accept: 'application/vnd.github.raw' } });
    if (raw.ok) return new Response(raw.body, { headers: { 'Content-Type': /\.png$/.test(path) ? 'image/png' : /\.webp$/.test(path) ? 'image/webp' : 'image/jpeg', 'Cache-Control': 'private, max-age=300' } });
  }
  const headers = new Headers(res.headers);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('X-Robots-Tag', 'noindex');
  headers.set('Referrer-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, headers });
}

function json(obj, status, extra) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }, extra || {}),
  });
}
