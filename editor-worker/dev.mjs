// Try the editor on your own computer, without Cloudflare or GitHub:
//   node build.js && node editor-worker/dev.mjs     then open http://localhost:8788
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

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const s = String(url);
  if (s.startsWith(TEAM + '/cdn-cgi/access/certs')) return new Response(JSON.stringify({ keys: [jwk] }));
  if (s.startsWith('http://fake-github.local/')) return fakeGitHub(s, init);
  if (s.startsWith('http://fake-site.local/')) return fakeSite(s);
  return realFetch(url, init);
};

const env = {
  GITHUB_TOKEN: 'dev-token', GITHUB_REPO: 'HybridHubNqy/HybridHub', GITHUB_API: 'http://fake-github.local',
  SITE_ORIGIN: 'http://fake-site.local', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: 'dev-aud',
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
