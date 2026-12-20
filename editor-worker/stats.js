/* Website stats for the owners' dashboard (/stats), read from Cloudflare Web Analytics.

   GET /api/stats?from=YYYY-MM-DD&to=YYYY-MM-DD[&source=..][&page=..][&device=..][&country=..]
   returns totals (and the same totals for the period just before), visits by day, and breakdowns by source,
   page, device, country, browser, hour and weekday, all with the filters applied. Clicking any of those on the
   dashboard adds it as a filter, which is how the owners drill down.

   Needs CF_API_TOKEN (a Worker secret: an API token with Account Analytics Read), CF_ACCOUNT_ID and
   CF_SITE_TAG (in wrangler.toml). Cloudflare only lets one question cover about 13 weeks, so longer ranges
   are refused. Small sites are sampled (about 1 in 10 page views is recorded and multiplied up). */

export const SOURCES = [
  // name, test on the referring host, GraphQL filter for that source
  ['Google', /(^|\.)google\./, { refererHost_like: '%google.%' }],
  ['Instagram', /instagram\.com$/, { refererHost_like: '%instagram.com' }],
  ['Facebook', /(facebook\.com|fb\.me)$/, { refererHost_like: '%facebook.com' }],
  ['Bing', /(^|\.)bing\.com$/, { refererHost_like: '%bing.com' }],
  ['WodBoard', /wodboard\.com$/, { refererHost_like: '%wodboard.com' }],
];
export const DIRECT = 'Direct or app';
const DEVICES = new Set(['mobile', 'desktop', 'tablet']);
// Instagram bio links (see build.js): each is counted under its own address.
export const BIO = { '/ig': '/ig (Instagram)', '/join': '/join (Instagram)', '/signup': '/signup (Instagram)', '/classes': '/classes (Instagram)', '/coach': '/coach (Instagram)' };
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const ownHost = (h) => /(^|\.)hybridhubnqy\.co\.uk$/.test(h) || /\.workers\.dev$/.test(h);
export function sourceName(host) {
  if (!host) return DIRECT;
  for (const [name, re] of SOURCES) if (re.test(host)) return name;
  return host.replace(/^(www|m|l|lm)\./, '');
}
// "/memberships.html", "/memberships" and "/memberships/" are one page. The home page is "/".
export function pageName(p) {
  p = String(p || '/').replace(/\/index\.html$/, '/').replace(/\.html$/, '').replace(/(.)\/$/, '$1');
  return p || '/';
}
function pagePaths(name) {
  if (name === '/') return ['/', '/index.html'];
  return [name, name + '.html', name + '/'];
}

// Turns the dashboard's choices into a checked set of filters, or throws a message for the owner.
export function readQuery(params, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  let to = params.get('to') || today, from = params.get('from');
  if (!DAY.test(to)) throw new Error('That end date is not a date.');
  if (!from) from = addDays(to, -29);
  if (!DAY.test(from)) throw new Error('That start date is not a date.');
  if (from > to) [from, to] = [to, from];
  if (to > today) to = today;
  const days = dayDiff(from, to) + 1;
  if (days > 91) throw new Error('Cloudflare can only look at up to 13 weeks at once. Pick a shorter range.');
  const f = { from, to, days };
  const source = params.get('source');
  if (source) {
    if (source.length > 100 || !(source === DIRECT || SOURCES.some((s) => s[0] === source) || /^[a-z0-9.-]+$/.test(source))) throw new Error('Unknown source.');
    f.source = source;
  }
  const page = params.get('page');
  if (page) {
    if (page.length > 100 || !/^\/[A-Za-z0-9._\/-]*$/.test(page)) throw new Error('Unknown page.');
    f.page = pageName(page);
  }
  const device = params.get('device');
  if (device) { if (!DEVICES.has(device)) throw new Error('Unknown device.'); f.device = device; }
  const country = params.get('country');
  if (country) { if (!/^[A-Z]{2}$/.test(country)) throw new Error('Unknown country.'); f.country = country; }
  return f;
}

const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);

// GraphQL filter text. Every value in it has been checked by readQuery; JSON.stringify quotes them.
function filterText(env, f, from, to) {
  const and = [
    { datetime_geq: from + 'T00:00:00Z' }, { datetime_lt: addDays(to, 1) + 'T00:00:00Z' },
    { siteTag: env.CF_SITE_TAG }, { bot: 0 },
  ];
  if (f.source === DIRECT) and.push({ refererHost: '' });
  else if (f.source) {
    const known = SOURCES.find((s) => s[0] === f.source);
    and.push(known ? known[2] : { OR: [{ refererHost: f.source }, { refererHost: 'www.' + f.source }, { refererHost: 'm.' + f.source }, { refererHost: 'l.' + f.source }] });
  }
  if (f.page) and.push({ requestPath_in: pagePaths(f.page) });
  if (f.device) and.push({ deviceType: f.device });
  if (f.country) and.push({ countryName: f.country });
  return toGraphQL({ AND: and });
}
// JSON-like, but with bare keys, as GraphQL wants.
function toGraphQL(v) {
  if (Array.isArray(v)) return '[' + v.map(toGraphQL).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.entries(v).map(([k, x]) => k + ':' + toGraphQL(x)).join(',') + '}';
  return JSON.stringify(v);
}

export function buildQuery(env, f) {
  const cur = filterText(env, f, f.from, f.to);
  const prevTo = addDays(f.from, -1), prevFrom = addDays(prevTo, -(f.days - 1));
  const prev = filterText(env, f, prevFrom, prevTo);
  const g = (alias, filter, dims, limit, order = 'count_DESC') =>
    `${alias}: rumPageloadEventsAdaptiveGroups(limit:${limit},filter:${filter},orderBy:[${order}]){count sum{visits}${dims ? ` dimensions{${dims}}` : ''}}`;
  const q = `{viewer{accounts(filter:{accountTag:${JSON.stringify(env.CF_ACCOUNT_ID)}}){
  ${g('total', cur, '', 1)}
  ${g('prev', prev, '', 1)}
  ${g('daily', cur, 'date', 100, 'date_ASC')}
  ${g('sources', cur, 'refererHost', 200)}
  ${g('pages', cur, 'requestPath', 200)}
  ${g('devices', cur, 'deviceType', 10)}
  ${g('countries', cur, 'countryName', 100)}
  ${g('browsers', cur, 'userAgentBrowser', 20)}
  ${g('hours', cur, 'datetimeHour', 2500)}
}}}`;
  return { q, prevFrom, prevTo };
}

const sum = (rows) => rows.reduce((a, r) => ({ views: a.views + r.count, visits: a.visits + r.sum.visits }), { views: 0, visits: 0 });
function group(rows, key, keep) {
  const m = new Map();
  for (const r of rows) {
    const k = key(r);
    if (k == null) continue;
    const o = m.get(k) || { name: k, views: 0, visits: 0 };
    o.views += r.count; o.visits += r.sum.visits; m.set(k, o);
  }
  return [...m.values()].filter(keep || (() => true));
}
const byViews = (a, b) => b.views - a.views || b.visits - a.visits;

// Turns Cloudflare's answer into what the dashboard draws.
export function shape(data, f, extra) {
  const a = data.viewer.accounts[0];
  const total = sum(a.total), prev = sum(a.prev);
  const days = new Map(a.daily.map((r) => [r.dimensions.date, { date: r.dimensions.date, views: r.count, visits: r.sum.visits }]));
  const daily = [];
  for (let d = f.from; d <= f.to; d = addDays(d, 1)) daily.push(days.get(d) || { date: d, views: 0, visits: 0 });
  const sources = group(a.sources, (r) => (ownHost(r.dimensions.refererHost) ? null : sourceName(r.dimensions.refererHost)), (r) => r.visits > 0)
    .sort((x, y) => y.visits - x.visits || y.views - x.views);
  const pages = group(a.pages, (r) => pageName(r.dimensions.requestPath)).sort(byViews)
    .map((p) => Object.assign(p, BIO[p.name] ? { label: BIO[p.name] } : {}));
  const devices = group(a.devices, (r) => r.dimensions.deviceType || 'other').sort(byViews);
  const countries = group(a.countries, (r) => r.dimensions.countryName || '??').sort(byViews);
  const browsers = group(a.browsers, (r) => r.dimensions.userAgentBrowser || 'Other').sort(byViews);
  // Hours and weekdays in UK time.
  const hours = Array.from({ length: 24 }, (_, h) => ({ name: h, views: 0, visits: 0 }));
  const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((n) => ({ name: n, views: 0, visits: 0 }));
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', hourCycle: 'h23', weekday: 'short' });
  for (const r of a.hours) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(r.dimensions.datetimeHour)).map((p) => [p.type, p.value]));
    const h = hours[+parts.hour % 24], w = weekdays.find((x) => x.name === parts.weekday);
    if (h) { h.views += r.count; h.visits += r.sum.visits; }
    if (w) { w.views += r.count; w.visits += r.sum.visits; }
  }
  const bio = Object.entries(BIO).map(([p, label]) => {
    const row = pages.find((x) => x.name === p);
    return { name: p, label, views: row ? row.views : 0, visits: row ? row.visits : 0 };
  });
  return {
    filters: f, total, prev: Object.assign(prev, { from: extra.prevFrom, to: extra.prevTo }),
    daily, sources, pages, devices, countries, browsers, hours, weekdays, bio,
    updated: new Date().toISOString(),
  };
}

// Cloudflare's answers are kept for 10 minutes, so clicking around doesn't ask again every time.
export async function getStats(request, env, ctx) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !env.CF_SITE_TAG) {
    return { status: 503, body: { error: "The stats aren't set up yet (the Cloudflare token is missing). See editor-worker/README.md, step 5." } };
  }
  let f;
  try { f = readQuery(new URL(request.url).searchParams); } catch (e) { return { status: 400, body: { error: e.message } }; }
  const key = new Request('https://stats.cache/' + encodeURIComponent(JSON.stringify(f)));
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return { status: 200, body: await hit.json() };
  }
  const { q, prevFrom, prevTo } = buildQuery(env, f);
  const api = (env.CF_API || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
  const res = await fetch(api + '/graphql', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.CF_API_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: q }),
  });
  const out = await res.json().catch(() => null);
  if (!res.ok || !out || (out.errors && out.errors.length) || !out.data) {
    const msg = out && out.errors && out.errors[0] ? out.errors[0].message : 'HTTP ' + res.status;
    console.error('Cloudflare analytics: ' + msg);
    const auth = res.status === 401 || res.status === 403 || /auth|permission|token/i.test(msg);
    return { status: 502, body: { error: auth ? "Cloudflare refused the stats token. It may have expired or lack 'Account Analytics: Read'." : "Couldn't get the stats from Cloudflare. Try again in a minute." } };
  }
  const body = shape(out.data, f, { prevFrom, prevTo });
  if (cache) {
    const put = cache.put(key, new Response(JSON.stringify(body), { headers: { 'Cache-Control': 'max-age=600' } }));
    if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put;
  }
  return { status: 200, body };
}
