#!/usr/bin/env node
/* Builds the Hybrid Hub website into _site/.
   Pages are HTML templates in src/, filled from the JSON files in content/ (which owners edit on the page at
   /edit, or in Pages CMS). The filling-in is done by src/engine.js, which the on-page editor also uses.
   No dependencies: needs Node 18 or later. Run: node build.js */
'use strict';
const fs = require('fs');
const path = require('path');
const engine = require('./src/engine');

const ROOT = __dirname;
const OUT = path.join(ROOT, '_site');
const { PAGES, LANDINGS } = engine;
// Pages from the old Wix site (from its sitemap) and where they now live. The 404 page has the same list as a fallback.
// Instagram bio links that pass through the site on their way to WodBoard, so the clicks are counted.
const WODBOARD_LINKS = {
  signup: 'https://www.wodboard.com/locations/855/signup/68791784bc',
  classes: 'https://www.wodboard.com/locations/855/drop_ins/68791784bc',
  // The site's own "Book a drop-in session" buttons. Replaces the old call-back form page, so drop-ins book
  // straight on WodBoard; kept apart from /classes so site clicks and Instagram bio clicks count separately.
  dropin: 'https://www.wodboard.com/locations/855/drop_ins/68791784bc',
  // The WodBoard sign-up button on the Memberships page (gym only, HYROX and class packs). Kept apart from /signup
  // so Memberships-page taps and Instagram bio taps count separately.
  'join-online': 'https://www.wodboard.com/locations/855/signup/68791784bc',
};

const OLD_WIX_PAGES = {
  'applytojointhehub': 'apply.html',
  'registerforstart': 'apply.html?plan=START',
  'hyperice': 'recovery.html',
  'book-online': 'train.html',
  'pricing-plans/list': 'memberships.html',
  'service-page/functional-fitness': 'train.html',
  'service-page/premium-open-gym': 'memberships.html',
  'service-page/strength-conditioning': 'train.html',
  'xmasparty': '',
  'blank': '', 'blank-1': '', 'blank-2': '', 'blank-3': '', 'copy-of-founders5': '',
};
const siteBaseFor = (data) => String(data.site.site_url || '').replace(/\/+$/, '');
const { escapeHTML } = engine;
const warn = (msg) => console.warn('Warning: ' + msg);

function readJSON(name, fallback) {
  const file = path.join(ROOT, 'content', name + '.json');
  if (fallback !== undefined && !fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Everything in content/ as saved: one entry per file, plus pages added in the editor (content/pages/*.json).
function readContent() {
  const raw = {};
  for (const name of engine.CONTENT.concat(['settings'], Object.values(LANDINGS))) raw[name] = readJSON(name);
  raw.layout = readJSON('layout', {});
  raw.pages = {};
  const dir = path.join(ROOT, 'content', 'pages');
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).sort()) {
      const m = /^([a-z0-9][a-z0-9-]*)\.json$/.exec(f);
      if (!m) continue;
      if (engine.RESERVED.includes(m[1])) { warn(`content/pages/${f}: that address is already used by the site, so it's skipped`); continue; }
      raw.pages[m[1]] = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    }
  }
  return raw;
}

// Templates for pages, shared parts and blocks, for the engine (and, as one file, for the editor).
function readTemplates() {
  const read = (...p) => fs.readFileSync(path.join(ROOT, 'src', ...p), 'utf8');
  const T = { templates: {}, partials: {}, blocks: {} };
  for (const p of PAGES.concat(['landing', 'page'])) T.templates[p] = read(p + '.html');
  for (const f of fs.readdirSync(path.join(ROOT, 'src', 'partials'))) if (f.endsWith('.html')) T.partials[f.slice(0, -5)] = read('partials', f);
  for (const f of fs.readdirSync(path.join(ROOT, 'src', 'blocks'))) if (f.endsWith('.html')) T.blocks[f.slice(0, -5)] = read('blocks', f);
  T.library = JSON.parse(read('blocks', 'library.json'));
  return T;
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b); else fs.copyFileSync(a, b);
  }
}

// Timetable in the site's own design: read the class list behind WodBoard's embed when the site is built.
// The publish workflow rebuilds every hour, so it stays current. If WodBoard can't be reached, the page
// falls back to WodBoard's own embedded timetable.
const TZ = 'Europe/London';
function londonParts(date) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const o = {};
  for (const p of f.formatToParts(date)) o[p.type] = p.value;
  return o;
}
async function loadTimetable(train) {
  if (train.timetable_style !== 'own' || !train.timetable_data_url) return null;
  const now = new Date();
  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(now.getTime() + i * 86400000);
    const p = londonParts(d);
    const key = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d); // YYYY-MM-DD
    days.push({ key, weekday: i === 0 ? 'Today' : p.weekday, daynum: p.day, full: `${i === 0 ? 'Today, ' : ''}${p.weekday} ${p.day} ${p.month}`, classes: [] });
  }
  // WodBoard returns at most 7 days at a time.
  const end = new Date(new Date(days[0].key + 'T00:00:00Z').getTime() + 7 * 86400000).toISOString().slice(0, 10);
  const url = `${train.timetable_data_url}${train.timetable_data_url.includes('?') ? '&' : '?'}start=${days[0].key}&end=${end}`;
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const events = await res.json();
    if (!Array.isArray(events)) throw new Error('unexpected data');
    for (const e of events) {
      const start = new Date(e.start), finish = new Date(e.end);
      if (isNaN(start) || finish < now) continue;
      const key = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(start);
      const day = days.find((d) => d.key === key);
      if (!day) continue;
      const s = londonParts(start), f = londonParts(finish);
      // Link each class straight to that session in WodBoard (members sign in, then book). If the class
      // has no id, or no class link is set, fall back to the general booking link.
      // Class links pass through book.html (built below), which counts the tap as /book and then opens the class.
      const bookUrl = train.timetable_class_url && e.id != null && /^\d+$/.test(String(e.id))
        ? 'book.html?id=' + e.id
        : train.timetable_book_url;
      day.classes.push({ sort: start.getTime(), start: `${s.hour}:${s.minute}`, end: `${f.hour}:${f.minute}`, title: String(e.title || 'Class').trim(), book_url: bookUrl });
    }
    for (const d of days) d.classes.sort((a, b) => a.sort - b.sort);
    console.log(`Timetable: ${events.length} classes read from WodBoard`);
    return days;
  } catch (err) {
    console.warn(`Warning: couldn't read the WodBoard timetable (${err.message}); showing WodBoard's embed instead`);
    return null;
  }
}

// Instagram: latest posts from a Behold JSON feed (behold.so, free plan). Read at build time,
// so the feed only gets ~1 request an hour however many people visit the site.
function ago(date, now) {
  const mins = Math.max(0, (now - date) / 60000);
  if (mins < 60) return Math.max(1, Math.round(mins)) + 'm';
  if (mins < 1440) return Math.round(mins / 60) + 'h';
  if (mins < 10080) return Math.round(mins / 1440) + 'd';
  if (mins < 525600) return Math.round(mins / 10080) + 'w';
  return Math.round(mins / 525600) + 'y';
}
async function loadInstagram(site) {
  const url = String(site.instagram_feed_url || '').trim();
  if (!url) return [];
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const feed = await res.json();
    const posts = Array.isArray(feed) ? feed : feed.posts;
    if (!Array.isArray(posts)) throw new Error('unexpected data');
    const now = Date.now();
    const out = posts.map((p) => {
      const sizes = p.sizes || {};
      const img = (sizes.medium || sizes.large || sizes.small || {}).mediaUrl || p.thumbnailUrl || (p.mediaType !== 'VIDEO' && p.mediaUrl);
      if (!img || !/^https:\/\//.test(img) || !/^https:\/\/(www\.)?instagram\.com\//.test(p.permalink || '')) return null;
      const caption = String(p.prunedCaption || p.caption || '').replace(/\s+/g, ' ').trim();
      const when = new Date(p.timestamp);
      return {
        image: img, link: p.permalink,
        alt: caption ? caption.slice(0, 120) : 'Instagram post from Hybrid Hub',
        ago: isNaN(when) ? '' : ago(when, now),
        is_video: p.mediaType === 'VIDEO',
        is_album: p.mediaType === 'CAROUSEL_ALBUM',
      };
    }).filter(Boolean).slice(0, 6);
    console.log(`Instagram: ${out.length} posts read from the feed`);
    return out;
  } catch (err) {
    console.warn(`Warning: couldn't read the Instagram feed (${err.message}); hiding the Instagram section`);
    return [];
  }
}

// Writes the site: every page, the old Wix addresses, the sitemap, and the editor's files (_edit/).
async function build() {
  const raw = readContent();
  const T = readTemplates();
  // Things read from elsewhere each time the site publishes (hourly).
  const settings = raw.settings || {};
  const extras = {
    timetable_days: await loadTimetable(Object.assign({}, raw.train, settings.timetable || {})),
    instagram_posts: await loadInstagram(Object.assign({}, raw.site, settings.site || {})),
  };
  const data = engine.prepare(raw, extras, warn);
  const pages = engine.pageList(data);

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  for (const p of pages) {
    const { file, html } = engine.renderPage(T, data, p.id, { raw, warn });
    fs.writeFileSync(path.join(OUT, file), html);
  }
  // ig.html: the clean link for the Instagram bio (hybridhubnqy.co.uk/ig). It is the home page under its own
  // address, so visits show as /ig in Cloudflare and form emails say Instagram. Its canonical link points to the home page.
  fs.copyFileSync(path.join(OUT, 'index.html'), path.join(OUT, 'ig.html'));
  // join.html and coach.html: the same idea for the Memberships and Online coaching links in the Instagram bio.
  for (const [to, from] of [['join.html', 'memberships.html'], ['coach.html', 'coaching.html']]) {
    if (fs.existsSync(path.join(OUT, from))) fs.copyFileSync(path.join(OUT, from), path.join(OUT, to));
  }
  // signup.html and classes.html: links for the Instagram bio that go on to WodBoard. Each page loads first, so the
  // visit is counted in Cloudflare (/signup, /classes), then sends the visitor on after a moment.
  const token = data.site.analytics_token;
  // pick: script that sets the variable `to` (the WodBoard address) before the page sends the visitor on.
  const wodboardPage = (to, pick) => `<!doctype html>\n<html lang="en-GB">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="robots" content="noindex">\n<title>Opening WodBoard · ${escapeHTML(data.site.title)}</title>\n<style>body{font:17px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;text-align:center}a{color:inherit}</style>\n</head>\n<body>\n<p>Taking you to WodBoard…<br><a id="go" href="${escapeHTML(to)}">Tap here if nothing happens</a></p>\n${token ? `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='${escapeHTML(JSON.stringify({ token }))}'></script>\n` : ''}<script>var to=${JSON.stringify(to)};${pick || ''}document.getElementById('go').href=to;addEventListener('load',function(){setTimeout(function(){location.replace(to)},700)})</script>\n</body>\n</html>\n`;
  for (const [name, to] of Object.entries(WODBOARD_LINKS)) fs.writeFileSync(path.join(OUT, name + '.html'), wodboardPage(to));
  // book.html?id=123: the timetable's class links. Counted as /book, then opens that class on WodBoard
  // (members sign in there and book). Without a valid id it opens the general booking page.
  if (data.train.timetable_class_url) {
    const [before, after] = data.train.timetable_class_url.split('{id}');
    fs.writeFileSync(path.join(OUT, 'book.html'), wodboardPage(data.train.timetable_book_url || before,
      `var id=new URLSearchParams(location.search).get('id');if(id&&/^\\d{1,12}$/.test(id))to=${JSON.stringify(before)}+id+${JSON.stringify(after || '')};`));
  }
  // start.html: START is now part of the Apply page; this small page sends old links there.
  for (const f of ['site.css', 'site.js', 'favicon.svg', 'apple-touch-icon.png', '404.html', 'start.html']) fs.copyFileSync(path.join(ROOT, 'src', f), path.join(OUT, f));
  // Old addresses from the Wix site get a small page that sends visitors (and Google) to the new page.
  // Unlike the 404 page's fallback, these answer "found", so Google moves the old results across.
  for (const [from, to] of Object.entries(OLD_WIX_PAGES)) {
    const target = (siteBaseFor(data) || '') + '/' + to;
    const dir = path.join(OUT, from);
    fs.mkdirSync(dir, { recursive: true });
    const up = '../'.repeat(from.split('/').length);
    fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html>\n<html lang="en-GB">\n<head>\n<meta charset="utf-8">\n<title>Moved · ${escapeHTML(data.site.title)}</title>\n<link rel="canonical" href="${escapeHTML(target)}">\n<meta http-equiv="refresh" content="0; url=${escapeHTML(up + to)}">\n</head>\n<body>\n<p>This page has moved: <a href="${escapeHTML(up + to)}">continue</a>.</p>\n<script>location.replace(${JSON.stringify(up + to)} + location.hash)</script>\n</body>\n</html>\n`);
  }
  copyDir(path.join(ROOT, 'images'), path.join(OUT, 'images'));
  writeEditor(T, extras, data);
  // Until launch, ask search engines not to list the site (each page also carries a noindex tag).
  const siteBase = siteBaseFor(data);
  const listed = data.site.launched && siteBase;
  fs.writeFileSync(path.join(OUT, 'robots.txt'), data.site.launched ? 'User-agent: *\nAllow: /\nDisallow: /_edit/\nDisallow: /edit/\n' + (listed ? `Sitemap: ${siteBase}/sitemap.xml\n` : '') : 'User-agent: *\nDisallow: /\n');
  if (listed) {
    const urls = pages.filter((p) => !WODBOARD_LINKS[p.id] && engine.isLive(data, p.id) && !(p.slug && data.pages[p.slug].hidden))
      .map((p) => `  <url><loc>${siteBase}${p.id === 'index' ? '/' : '/' + p.file}</loc></url>`).join('\n');
    fs.writeFileSync(path.join(OUT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
  }
  fs.writeFileSync(path.join(OUT, '.nojekyll'), '');
  console.log(`Built ${pages.length} pages into _site/ (${data.site.launched ? 'launched' : 'preview, not indexed'})`);
}

// The on-page editor. Its page (_edit/index.html) only works through the editor's own address (the Cloudflare
// Worker in editor-worker/), which asks the owners to log in and saves their changes. /edit sends people there.
function writeEditor(T, extras, data) {
  const dir = path.join(OUT, '_edit');
  copyDir(path.join(ROOT, 'src', 'editor'), dir);
  // The stats dashboard's page. Like the editor, it only shows numbers through the editor's address, after login.
  copyDir(path.join(ROOT, 'src', 'stats'), path.join(OUT, '_stats'));
  fs.copyFileSync(path.join(ROOT, 'src', 'engine.js'), path.join(dir, 'engine.js'));
  fs.writeFileSync(path.join(dir, 'engine.json'), JSON.stringify({ T, extras, commit: process.env.GITHUB_SHA || '' }));
  const url = String(data.site.editor_url || '').trim();
  fs.mkdirSync(path.join(OUT, 'edit'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'edit', 'index.html'), `<!doctype html>\n<html lang="en-GB">\n<head>\n<meta charset="utf-8">\n<meta name="robots" content="noindex">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>Edit the website · ${escapeHTML(data.site.title)}</title>\n${url ? `<meta http-equiv="refresh" content="0; url=${escapeHTML(url)}">\n` : ''}<style>body{font:17px/1.5 system-ui,sans-serif;max-width:32em;margin:15vh auto;padding:0 24px}</style>\n</head>\n<body>\n${url ? `<p>Opening the editor… <a href="${escapeHTML(url)}">Continue</a></p>` : '<h1>The editor isn\'t set up yet</h1><p>See <b>editor-worker/README.md</b> in the website\'s GitHub repository.</p>'}\n</body>\n</html>\n`);
  const statsUrl = url ? url.replace(/\/+$/, '') + '/stats' : '';
  fs.mkdirSync(path.join(OUT, 'stats'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'stats', 'index.html'), `<!doctype html>\n<html lang="en-GB">\n<head>\n<meta charset="utf-8">\n<meta name="robots" content="noindex">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>Website stats · ${escapeHTML(data.site.title)}</title>\n${statsUrl ? `<meta http-equiv="refresh" content="0; url=${escapeHTML(statsUrl)}">\n` : ''}<style>body{font:17px/1.5 system-ui,sans-serif;max-width:32em;margin:15vh auto;padding:0 24px}</style>\n</head>\n<body>\n${statsUrl ? `<p>Opening the stats… <a href="${escapeHTML(statsUrl)}">Continue</a></p>` : '<h1>The stats aren\'t set up yet</h1><p>See <b>editor-worker/README.md</b> in the website\'s GitHub repository.</p>'}\n</body>\n</html>\n`);
}

if (require.main === module) {
  build().catch((e) => { console.error('Build failed: ' + e.message); process.exit(1); });
}
module.exports = { build, readContent, readTemplates };
