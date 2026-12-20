/* Hybrid Hub website stats dashboard. Reads /api/stats (editor-worker/stats.js) and draws it.
   Everything the owner picks (dates and filters) lives in the address after #, so Back works and a link can be shared. */
(function () {
  'use strict';
  var PAGES = {
    '/': 'Home', '/memberships': 'Memberships', '/train': 'Train / timetable', '/visit': 'Visit', '/dropin': 'Drop-in form',
    '/apply': 'Apply to join', '/coaching': 'Online coaching', '/recovery': 'Recovery', '/hyrox-newquay': 'HYROX',
    '/drop-in-newquay': 'Visitors page', '/privacy': 'Privacy', '/news': 'News', '/start': 'START (old link)'
  };
  var BIO_NAMES = { '/ig': '/ig (home)', '/join': '/join', '/signup': '/signup', '/classes': '/classes', '/coach': '/coach' };
  var DEVICES = { mobile: 'Phone', desktop: 'Computer', tablet: 'Tablet' };
  var LABELS = { source: 'From', page: 'Page', device: 'Device', country: 'Country' };
  var countryNames = null;
  try { countryNames = new Intl.DisplayNames(['en-GB'], { type: 'region' }); } catch (e) {}
  var nf = new Intl.NumberFormat('en-GB');
  var $ = function (id) { return document.getElementById(id); };
  var state = {}, data = null, metric = 'visits', req = 0;

  var today = function () { var d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).toISOString().slice(0, 10); };
  var addDays = function (d, n) { return new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10); };
  var dayLabel = function (d, long) { return new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', long ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short' }); };
  function labelFor(key, value) {
    if (key === 'page') return PAGES[value] || value;
    if (key === 'device') return DEVICES[value] || value;
    if (key === 'country') return (countryNames && value !== '??' ? countryNames.of(value) : value) || value;
    return value;
  }

  /* ---------- state in the address ---------- */
  function readHash() {
    var p = new URLSearchParams(location.hash.slice(1));
    var s = {};
    ['from', 'to', 'source', 'page', 'device', 'country'].forEach(function (k) { if (p.get(k)) s[k] = p.get(k); });
    if (!s.to) s.to = today();
    if (!s.from) s.from = addDays(s.to, -29);
    return s;
  }
  function go(change) {
    var s = Object.assign({}, state, change);
    Object.keys(s).forEach(function (k) { if (s[k] == null || s[k] === '') delete s[k]; });
    var h = '#' + new URLSearchParams(s).toString();
    if (h !== location.hash) location.hash = h; else load();
  }
  window.addEventListener('hashchange', load);

  /* ---------- controls ---------- */
  document.querySelectorAll('[data-range]').forEach(function (b) {
    b.addEventListener('click', function () { var n = +b.dataset.range; go({ to: today(), from: addDays(today(), -(n - 1)) }); });
  });
  $('from').addEventListener('change', function () { if ($('from').value) go({ from: $('from').value }); });
  $('to').addEventListener('change', function () { if ($('to').value) go({ to: $('to').value }); });
  document.querySelectorAll('[data-metric]').forEach(function (b) {
    if (b.tagName !== 'BUTTON') return;
    b.addEventListener('click', function () {
      metric = b.dataset.metric;
      document.querySelectorAll('.toggle button').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
      drawDaily();
    });
  });

  function drawControls() {
    $('from').value = state.from; $('to').value = state.to; $('to').max = today(); $('from').max = state.to;
    var span = Math.round((Date.parse(state.to) - Date.parse(state.from)) / 864e5) + 1;
    document.querySelectorAll('[data-range]').forEach(function (b) {
      b.setAttribute('aria-pressed', String(state.to === today() && +b.dataset.range === span));
    });
    var f = $('filters');
    f.replaceChildren();
    var any = false;
    if (state.from === state.to) { f.append(chip('Day: ' + dayLabel(state.from, true), { from: addDays(state.to, -29) })); any = true; }
    ['source', 'page', 'device', 'country'].forEach(function (k) {
      if (!state[k]) return;
      any = true;
      var o = {}; o[k] = null;
      f.append(chip(LABELS[k] + ': ' + labelFor(k, state[k]), o));
    });
    if (any) {
      var c = document.createElement('button');
      c.type = 'button'; c.className = 'chip clear'; c.textContent = 'Clear all';
      c.addEventListener('click', function () { go({ source: null, page: null, device: null, country: null, from: state.from === state.to ? addDays(state.to, -29) : state.from }); });
      f.append(c);
    }
  }
  function chip(text, change) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'chip';
    b.setAttribute('aria-label', 'Remove filter ' + text);
    var s = document.createElement('span'); s.textContent = text;
    var x = document.createElement('b'); x.textContent = '×';
    b.append(s, x);
    b.addEventListener('click', function () { go(change); });
    return b;
  }

  /* ---------- loading ---------- */
  function load() {
    state = readHash();
    drawControls();
    var mine = ++req;
    document.body.classList.add('loading');
    var q = new URLSearchParams(state).toString();
    fetch('/api/stats?' + q, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json().catch(function () { return { error: 'Unexpected answer (' + r.status + ').' }; }); })
      .then(function (d) {
        if (mine !== req) return;
        document.body.classList.remove('loading');
        if (d.error) { showError(d.error); return; }
        $('error').hidden = true;
        data = d;
        draw();
      })
      .catch(function () { if (mine === req) { document.body.classList.remove('loading'); showError("Couldn't reach the stats. Check your connection and try again."); } });
  }
  function showError(msg) { var e = $('error'); e.textContent = msg; e.hidden = false; }

  /* ---------- drawing ---------- */
  function draw() {
    var t = data.total, p = data.prev;
    var phoneRow = data.devices.find(function (d) { return d.name === 'mobile'; });
    var devVisits = data.devices.reduce(function (a, d) { return a + d.visits; }, 0);
    var prevNote = 'vs ' + dayLabel(p.from) + (p.from !== p.to ? ' to ' + dayLabel(p.to) : '');
    setKpi('visits', nf.format(t.visits), change(t.visits, p.visits, prevNote));
    setKpi('views', nf.format(t.views), change(t.views, p.views, prevNote));
    var ppv = t.visits ? t.views / t.visits : 0, pppv = p.visits ? p.views / p.visits : 0;
    setKpi('ppv', t.visits ? ppv.toFixed(1) : '—', t.visits && p.visits ? change(ppv, pppv, prevNote, true) : null);
    setKpi('phone', devVisits ? Math.round(100 * (phoneRow ? phoneRow.visits : 0) / devVisits) + '%' : '—', null);
    drawSummary();
    drawDaily();
    rows('sources', data.sources, 'source', function (r) { return r.name; });
    rows('pages', data.pages, 'page', function (r) { return r.label || PAGES[r.name] || r.name; });
    rows('bio', data.bio, 'page', function (r) { return BIO_NAMES[r.name] || r.name; }, true);
    rows('devices', data.devices, 'device', function (r) { return DEVICES[r.name] || r.name; });
    rows('countries', data.countries, 'country', function (r) { return labelFor('country', r.name); });
    rows('browsers', data.browsers, null, function (r) { return r.name.replace(/([a-z])([A-Z])/g, '$1 $2'); });
    columns($('hours'), data.hours, { every: 6, label: function (d) { return d.name === 0 ? '12am' : d.name === 12 ? '12pm' : d.name < 12 ? d.name + 'am' : (d.name - 12) + 'pm'; }, tip: function (d) { return String(d.name).padStart(2, '0') + ':00 · ' + nf.format(d.views) + ' page views'; }, value: 'views' });
    columns($('weekdays'), data.weekdays, { label: function (d) { return d.name; }, tip: function (d) { return d.name + ' · ' + nf.format(d.views) + ' page views'; }, value: 'views' });
    drawForms(data.forms);
    $('updated').textContent = 'Figures from ' + dayLabel(data.filters.from, true) + ' to ' + dayLabel(data.filters.to, true) + '. Fetched ' + new Date(data.updated).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) + ' (kept for up to 10 minutes).';
  }
  function drawForms(f) {
    var off = !f || !f.ready;
    $('forms-off').hidden = !off;
    document.querySelector('[data-draw="forms-total"]').textContent = off ? '—' : nf.format(f.total);
    var simple = function (id, list) {
      var box = $(id); box.replaceChildren();
      if (off || !list.length) { var p = document.createElement('p'); p.className = 'empty'; p.textContent = off ? '' : 'None in these dates.'; box.append(p); return; }
      var max = list[0].n || 1;
      list.slice(0, 10).forEach(function (r) {
        var el = document.createElement('div'); el.className = 'row';
        var lab = document.createElement('span'); lab.className = 'lab'; lab.textContent = r.name; lab.title = r.name;
        var t = document.createElement('span'); t.className = 't'; var i = document.createElement('i'); i.style.width = (100 * r.n / max) + '%'; t.append(i);
        var v = document.createElement('span'); v.className = 'v'; v.textContent = nf.format(r.n);
        el.append(lab, t, v); box.append(el);
      });
    };
    simple('f-form', off ? [] : f.byForm); simple('f-heard', off ? [] : f.byHeard);
    simple('f-source', off ? [] : f.bySource); simple('f-choice', off ? [] : f.byChoice);
    var tb = $('f-recent'); tb.replaceChildren();
    (off ? [] : f.recent).forEach(function (r) {
      var tr = document.createElement('tr');
      [new Date(r.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }), r.form, r.choice || '—', r.heard || '—', r.source || '—']
        .forEach(function (x) { var td = document.createElement('td'); td.textContent = x; tr.append(td); });
      tb.append(tr);
    });
    if (!off && !f.recent.length) { var tr = document.createElement('tr'), td = document.createElement('td'); td.colSpan = 5; td.className = 'empty'; td.textContent = 'No forms sent in these dates.'; tr.append(td); tb.append(tr); }
  }
  function setKpi(k, value, delta) {
    document.querySelector('[data-k="' + k + '"]').textContent = value;
    var d = document.querySelector('[data-d="' + k + '"]');
    d.replaceChildren();
    if (delta) d.append(delta);
  }
  function change(now, before, note, decimal) {
    var frag = document.createDocumentFragment();
    if (!before && !now) return null;
    var s = document.createElement('span');
    if (!before) { s.textContent = 'none the period before'; frag.append(s); return frag; }
    var pct = Math.round(100 * (now - before) / before);
    s.className = pct > 0 ? 'up' : pct < 0 ? 'down' : '';
    s.textContent = (pct > 0 ? '▲ ' : pct < 0 ? '▼ ' : '') + Math.abs(pct) + '%';
    frag.append(s, document.createTextNode(' ' + note));
    return frag;
  }
  function drawSummary() {
    var el = $('summary');
    el.replaceChildren();
    var t = data.total;
    if (!t.views) { el.textContent = 'No visits recorded for this choice. Try a longer date range or fewer filters.'; return; }
    var srcTotal = data.sources.reduce(function (a, s) { return a + s.visits; }, 0);
    var parts = [];
    var top = data.sources[0];
    if (top && srcTotal && !state.source) parts.push(['Most visits came from ', top.name, ' (' + Math.round(100 * top.visits / srcTotal) + '%). ']);
    var named = data.sources.filter(function (s) { return s.name !== 'Direct or app'; })[0];
    if (named && named !== top && !state.source) parts.push(['The biggest named source was ', named.name, ' (' + Math.round(100 * named.visits / srcTotal) + '%). ']);
    var tp = data.pages[0];
    if (tp && !state.page) parts.push(['The most viewed page was ', tp.label || PAGES[tp.name] || tp.name, '. ']);
    var busy = data.hours.slice().sort(function (a, b) { return b.views - a.views; })[0];
    if (busy && busy.views) parts.push(['The busiest hour was ', (busy.name % 12 || 12) + (busy.name < 12 ? 'am' : 'pm'), '.']);
    parts.forEach(function (p) {
      el.append(document.createTextNode(p[0]));
      var b = document.createElement('b'); b.textContent = p[1]; el.append(b);
      el.append(document.createTextNode(p[2]));
    });
  }

  function rows(id, list, key, label, keepZero) {
    var box = $(id), metricKey = box.dataset.metric;
    box.replaceChildren();
    var shown = list.filter(function (r) { return keepZero || r[metricKey] > 0; }).slice(0, 12);
    if (!shown.length) { var p = document.createElement('p'); p.className = 'empty'; p.textContent = 'Nothing recorded for this choice.'; box.append(p); return; }
    var max = Math.max.apply(null, shown.map(function (r) { return r[metricKey]; })) || 1;
    shown.forEach(function (r) {
      var on = key && state[key] === r.name;
      var el = document.createElement(key ? 'button' : 'div');
      el.className = 'row' + (on ? ' on' : '');
      if (key) {
        el.type = 'button';
        el.setAttribute('aria-pressed', String(on));
        el.addEventListener('click', function () { var o = {}; o[key] = on ? null : r.name; go(o); });
      }
      var lab = document.createElement('span'); lab.className = 'lab'; lab.textContent = label(r); lab.title = label(r);
      var t = document.createElement('span'); t.className = 't';
      var i = document.createElement('i'); i.style.width = (100 * r[metricKey] / max) + '%'; t.append(i);
      var v = document.createElement('span'); v.className = 'v'; v.textContent = nf.format(r[metricKey]);
      el.title = label(r) + ': ' + nf.format(r.visits) + ' visits, ' + nf.format(r.views) + ' page views' + (key ? (on ? '. Tap to remove this filter.' : '. Tap to look at just these.') : '');
      el.append(lab, t, v);
      box.append(el);
    });
  }

  /* ---------- column charts ---------- */
  var NS = 'http://www.w3.org/2000/svg';
  function svgEl(n, a, parent) { var e = document.createElementNS(NS, n); for (var k in a) e.setAttribute(k, a[k]); if (parent) parent.append(e); return e; }
  function tipFor(box) {
    var t = box.querySelector('.tip');
    if (!t) { t = document.createElement('div'); t.className = 'tip'; box.append(t); }
    return {
      show: function (text, x, y) { t.textContent = text; t.style.opacity = 1; var w = t.offsetWidth; t.style.left = Math.max(0, Math.min(box.clientWidth - w, x - w / 2)) + 'px'; t.style.top = Math.max(0, y - 42) + 'px'; },
      hide: function () { t.style.opacity = 0; }
    };
  }
  function columns(box, list, o) {
    box._draw = function () {
      box.querySelectorAll('svg').forEach(function (s) { s.remove(); });
      var W = box.clientWidth || 300, h = o.h || 180, top = 10, bot = 24;
      var svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + h, height: h, role: 'img', 'aria-label': o.aria || box.closest('.card').querySelector('h2').textContent });
      box.prepend(svg);
      var val = function (d) { return d[o.value]; };
      var max = Math.max.apply(null, list.map(val)) || 1, n = list.length, gap = W / n, bw = Math.min(56, Math.max(2, gap * 0.7));
      var y = function (v) { return top + (h - top - bot) * (1 - v / max); };
      svgEl('line', { x1: 0, x2: W, y1: h - bot, y2: h - bot, stroke: '#dedbd3' }, svg);
      var tip = tipFor(box);
      var every = o.every || Math.max(1, Math.ceil(n / Math.max(2, Math.floor(W / 64))));
      list.forEach(function (d, i) {
        var x = i * gap + (gap - bw) / 2, on = o.on && o.on(d);
        var r = svgEl('rect', { x: x, y: y(val(d)), width: bw, height: Math.max(val(d) ? 2 : 0, h - bot - y(val(d))), rx: 2, fill: on ? '#ff5a1f' : '#0b0b0b' }, svg);
        var hit = svgEl('rect', { x: i * gap, y: 0, width: gap, height: h, fill: 'transparent', class: o.click ? 'hit' : '' }, svg);
        hit.addEventListener('pointerenter', function () { r.setAttribute('opacity', .7); tip.show(o.tip(d), x + bw / 2, y(val(d))); });
        hit.addEventListener('pointerleave', function () { r.removeAttribute('opacity'); tip.hide(); });
        if (o.click) hit.addEventListener('click', function () { tip.hide(); o.click(d); });
        if (i % every === 0) { var t = svgEl('text', { x: x + bw / 2, y: h - 7, 'text-anchor': i === 0 ? 'start' : 'middle' }, svg); t.textContent = o.label(d, i); }
      });
    };
    box._draw();
  }
  function drawDaily() {
    if (!data) return;
    columns($('daily'), data.daily, {
      h: 220, value: metric,
      label: function (d) { return dayLabel(d.date); },
      tip: function (d) { return dayLabel(d.date, true) + ' · ' + nf.format(d.visits) + ' visits, ' + nf.format(d.views) + ' page views'; },
      on: function (d) { return state.from === state.to && d.date === state.from; },
      click: function (d) { if (state.from === state.to) go({ from: addDays(d.date, -29), to: d.date }); else go({ from: d.date, to: d.date }); },
      aria: 'Bar chart of ' + (metric === 'visits' ? 'visits' : 'page views') + ' each day. Tap a day to look at just that day.'
    });
  }
  var ro = new ResizeObserver(function () { document.querySelectorAll('.chart').forEach(function (c) { if (c._draw) c._draw(); }); });
  document.querySelectorAll('.chart').forEach(function (c) { ro.observe(c); });

  load();
})();
