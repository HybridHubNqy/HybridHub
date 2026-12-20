// Try the editor on your own computer, without Cloudflare or GitHub:
//   node build.js && node editor-worker/dev.mjs     then open http://localhost:8788 (and /stats)
// It runs the real editor service (worker.js) with a pretend login and a pretend GitHub that holds this
// folder's content files in memory. Publishing works, but nothing is saved anywhere (it's printed instead),
// unless you add --write, which writes published files into this folder.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import worker from './worker.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = path.join(ROOT, '_site');
const PORT = +(process.env.PORT || 8788);
const WRITE = process.argv.includes('--write');

// Pretend Cloudflare Access: a real signed login token, checked by worker.js exactly as in production.
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = Object.assign(publicKey.export({ format: 'jwk' }), { kid: 'dev', alg: 'RS256', use: 'sig' });
const TEAM = 'http://fake-access.local';
const b64url = (b) => Buffer.from(b).toString('base64url');
function token(email) {
  const h = b64url(JSON.stringify({ alg: 'RS256', kid: 'dev', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const p = b64url(JSON.stringify({ aud: ['dev-aud'], email, iss: TEAM, exp: now + 3600, iat: now }));
  const s = crypto.createSign('RSA-SHA256').update(h + '.' + p).sign(privateKey);
  return `${h}.${p}.${b64url(s)}`;
}

// Pretend GitHub, holding content/ and images/uploads/ from this folder.
const objects = new Map(); // sha -> Buffer
const gitSha = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const put = (buf) => { const s = gitSha(buf); objects.set(s, buf); return s; };
let files = {}; // path -> sha
function walk(dir, rel) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel + e.name;
    if (e.isDirectory()) walk(path.join(dir, e.name), r + '/');
    else files[r] = put(fs.readFileSync(path.join(dir, e.name)));
  }
}
walk(path.join(ROOT, 'content'), 'content/');
walk(path.join(ROOT, 'images', 'uploads'), 'images/uploads/');
const commits = new Map(), trees = new Map();
const newId = () => crypto.randomBytes(20).toString('hex');
let head = newId();
trees.set('t0', { ...files });
commits.set(head, { tree: 't0' });
export const published = [];

async function fakeGitHub(url, init) {
  const u = new URL(url);
  const p = u.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '');
  const method = (init && init.method) || 'GET';
  const body = init && init.body ? JSON.parse(init.body) : null;
  const ok = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
  if (!/^Bearer dev-token$/.test((init && init.headers && init.headers.Authorization) || '')) return ok({ message: 'Bad credentials' }, 401);
  let m;
  if (method === 'GET' && p === '/git/ref/heads/main') return ok({ object: { sha: head } });
  if (method === 'GET' && (m = /^\/git\/commits\/(\w+)$/.exec(p))) return ok({ tree: { sha: commits.get(m[1]).tree } });
  if (method === 'GET' && (m = /^\/git\/trees\/(\w+)$/.exec(p))) return ok({ tree: Object.entries(trees.get(m[1])).map(([path, sha]) => ({ path, sha, type: 'blob' })) });
  if (method === 'GET' && (m = /^\/git\/blobs\/(\w+)$/.exec(p))) return ok({ content: objects.get(m[1]).toString('base64'), encoding: 'base64' });
  if (method === 'GET' && (m = /^\/contents\/(.+)$/.exec(p))) {
    const sha = trees.get(commits.get(head).tree)[decodeURIComponent(m[1])];
    return sha ? new Response(objects.get(sha)) : ok({ message: 'Not Found' }, 404);
  }
  if (method === 'POST' && p === '/git/blobs') return ok({ sha: put(Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8')) }, 201);
  if (method === 'POST' && p === '/git/trees') {
    const t = { ...trees.get(body.base_tree) };
    for (const e of body.tree) {
      if (e.sha === null) delete t[e.path];
      else t[e.path] = e.content != null ? put(Buffer.from(e.content, 'utf8')) : e.sha;
    }
    const id = newId(); trees.set(id, t); return ok({ sha: id }, 201);
  }
  if (method === 'POST' && p === '/git/commits') { const id = newId(); commits.set(id, { tree: body.tree, parents: body.parents, message: body.message, author: body.author }); return ok({ sha: id }, 201); }
  if (method === 'PATCH' && p === '/git/refs/heads/main') {
    const c = commits.get(body.sha);
    if (!c || c.parents[0] !== head) return ok({ message: 'Update is not a fast forward' }, 422);
    const before = trees.get(commits.get(head).tree), after = trees.get(c.tree);
    head = body.sha;
    const changed = Object.keys({ ...before, ...after }).filter((k) => before[k] !== after[k]);
    published.push({ message: c.message, author: c.author, changed });
    console.log(`\nPublished by ${c.author.email}: ${c.message.split('\n')[0]}\n  ${changed.join('\n  ')}`);
    if (WRITE) for (const k of changed) {
      const f = path.join(ROOT, k);
      if (after[k]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, objects.get(after[k])); } else fs.rmSync(f, { force: true });
    }
    return ok({ object: { sha: head } });
  }
  return ok({ message: 'Not handled by the pretend GitHub: ' + method + ' ' + p }, 404);
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
function fakeSite(url) {
  let p = decodeURIComponent(new URL(url).pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(SITE, path.normalize(p));
  if (!f.startsWith(SITE) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return new Response('Not found', { status: 404 });
  return new Response(fs.readFileSync(f), { headers: { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' } });
}

// Pretend Cloudflare Web Analytics for the stats page: the same made-up numbers whatever is asked, shaped like
// the real answer, so the dashboard can be tried without a token.
function fakeCloudflare(init) {
  const q = JSON.parse(init.body).query;
  if (!/^Bearer dev-cf-token$/.test(init.headers.Authorization)) return new Response(JSON.stringify({ errors: [{ message: 'not authorized' }] }), { status: 403 });
  const from = (/datetime_geq:"(\d{4}-\d{2}-\d{2})/.exec(q) || [])[1];
  const until = (/datetime_lt:"(\d{4}-\d{2}-\d{2})/.exec(q) || [])[1];
  const row = (count, visits, dimensions) => ({ count, sum: { visits }, dimensions });
  const daily = [], hours = [];
  for (let d = from, i = 0; d < until; d = new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10), i++) {
    const v = 10 * ((i * 7) % 5 + 1);
    daily.push(row(v * 2, v, { date: d }));
    for (const h of [8, 12, 13, 17, 21]) hours.push(row(10 * ((i + h) % 3 + 1), 10, { datetimeHour: d + 'T' + String(h).padStart(2, '0') + ':00:00Z' }));
  }
  const views = daily.reduce((a, r) => a + r.count, 0), visits = daily.reduce((a, r) => a + r.sum.visits, 0);
  const acc = {
    total: [row(views, visits)], prev: [row(Math.round(views * 0.8 / 10) * 10, Math.round(visits * 0.75 / 10) * 10)], daily, hours,
    sources: [row(400, 0, { refererHost: 'hybridhubnqy.co.uk' }), row(230, 230, { refererHost: '' }), row(120, 120, { refererHost: 'www.google.com' }), row(20, 20, { refererHost: 'www.facebook.com' }), row(10, 10, { refererHost: 'l.instagram.com' })],
    pages: [row(320, 320, { requestPath: '/' }), row(190, 40, { requestPath: '/memberships.html' }), row(100, 10, { requestPath: '/train.html' }), row(40, 20, { requestPath: '/join.html' }), row(30, 30, { requestPath: '/signup' }), row(20, 0, { requestPath: '/coaching.html' })],
    devices: [row(530, 230, { deviceType: 'mobile' }), row(250, 150, { deviceType: 'desktop' })],
    countries: [row(660, 280, { countryName: 'GB' }), row(30, 30, { countryName: 'US' }), row(20, 10, { countryName: 'IE' })],
    browsers: [row(290, 160, { userAgentBrowser: 'MobileSafari' }), row(160, 120, { userAgentBrowser: 'Chrome' })],
  };
  return new Response(JSON.stringify({ data: { viewer: { accounts: [acc] } }, errors: null }), { headers: { 'Content-Type': 'application/json' } });
}

// Pretend D1 database for form sends (only the two statements forms.js uses), with two example sends.
const formRows = [
  { at: new Date(Date.now() - 864e5).toISOString(), form: 'Apply to join', choice: 'Unlimited', heard: 'Instagram', source: 'instagram / bio link', device: 'mobile', country: 'GB' },
  { at: new Date(Date.now() - 3 * 864e5).toISOString(), form: 'Drop-in', choice: null, heard: 'Google', source: 'from google.com', device: 'desktop', country: 'GB' },
];
const fakeDB = {
  prepare(sql) {
    return { bind(...args) { return {
      async run() { if (/^INSERT/.test(sql)) { const [at, form, choice, heard, source, device, country] = args; formRows.push({ at, form, choice, heard, source, device, country }); console.log('Form sent:', form, '|', heard, '|', source); } return { success: true }; },
      async all() { return { results: formRows.filter((r) => r.at >= args[0] && r.at < args[1]).sort((a, b) => (a.at < b.at ? 1 : -1)) }; },
    }; } };
  },
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const s = String(url);
  if (s.startsWith(TEAM + '/cdn-cgi/access/certs')) return new Response(JSON.stringify({ keys: [jwk] }));
  if (s.startsWith('http://fake-github.local/')) return fakeGitHub(s, init);
  if (s.startsWith('http://fake-site.local/')) return fakeSite(s);
  if (s.startsWith('http://fake-cf.local/')) return fakeCloudflare(init);
  return realFetch(url, init);
};

const env = {
  GITHUB_TOKEN: 'dev-token', GITHUB_REPO: 'HybridHubNqy/HybridHub', GITHUB_API: 'http://fake-github.local',
  SITE_ORIGIN: 'http://fake-site.local', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: 'dev-aud',
  STATS_DB: fakeDB, DEV_ORIGIN: 'http://localhost:' + PORT,
  CF_API_TOKEN: 'dev-cf-token', CF_API: 'http://fake-cf.local', CF_ACCOUNT_ID: 'dev-account', CF_SITE_TAG: 'dev-site',
};

export function start(port = PORT) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    if (!req.headers['x-dev-logged-out']) headers.set('Cf-Access-Jwt-Assertion', token('owner@example.com'));
    const request = new Request(`http://localhost:${port}${req.url}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
    const out = await worker.fetch(request, env);
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  return new Promise((resolve) => server.listen(port, () => { console.log(`Editor running at http://localhost:${port}  (pretend login: owner@example.com)`); resolve(server); }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) start();
