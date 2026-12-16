/* Hybrid Hub on-page editor.
   Shows each page exactly as the site builds it (src/engine.js), lets the owners change words, photos, links and
   sections on the page itself, and publishes the changes through the editor service (/api, a Cloudflare Worker
   that checks the login and saves to GitHub). Nothing changes on the real site until Publish. */
(function () {
  'use strict';
  const E = window.HHEngine;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.prototype.slice.call((r || document).querySelectorAll(s));
  const frame = $('#frame'), stage = $('#stage'), toolbar = $('#toolbar'), modal = $('#modal');
  const DRAFT = 'hh-editor-draft';
  const state = {
    T: null, extras: null, raw: null, orig: {}, origNorm: {}, shas: {}, uploads: {}, blobs: {},
    history: [], pendingSnap: null, page: 'index', r: null, data: null, sel: null, anchor: null,
  };

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const pretty = (o) => JSON.stringify(o, null, 2) + '\n';
  const slugify = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  /* ---------- talking to the editor service ---------- */
  async function api(path, opts) {
    let res;
    try {
      res = await fetch(path, Object.assign({ credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, redirect: 'manual' }, opts));
    } catch (e) {
      const err = new Error("Couldn't reach the editor. Check your internet connection, or reload the page to log in again.");
      err.status = 0; throw err;
    }
    if (res.type === 'opaqueredirect' || res.status === 0) {
      const err = new Error('Your login has run out. Reload the page to log in again (your changes are kept on this device).');
      err.status = 401; throw err;
    }
    let body = null;
    try { body = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok) {
      const err = new Error((body && body.error) || 'The editor service answered ' + res.status);
      err.status = res.status; err.body = body; throw err;
    }
    return body;
  }

  /* ---------- content files ---------- */
  function keyOf(path) {
    let m = /^content\/pages\/([a-z0-9][a-z0-9-]*)\.json$/.exec(path);
    if (m) return 'pages.' + m[1];
    m = /^content\/([\w-]+)\.json$/.exec(path);
    return m ? m[1] : null;
  }
  const fileOf = (key) => key.startsWith('pages.') ? 'content/pages/' + key.slice(6) + '.json' : 'content/' + key + '.json';
  function getKey(key) { return key.startsWith('pages.') ? state.raw.pages[key.slice(6)] : state.raw[key]; }
  function allKeys() {
    return Object.keys(state.raw).filter((k) => k !== 'pages').concat(Object.keys(state.raw.pages).map((s) => 'pages.' + s));
  }

  function loadContent(content) {
    state.head = content.head;
    state.user = content.user || '';
    state.raw = { pages: {} };
    state.orig = {}; state.origNorm = {}; state.shas = {};
    for (const path of Object.keys(content.files)) {
      const key = keyOf(path);
      if (!key) continue;
      const f = content.files[path];
      let obj;
      try { obj = JSON.parse(f.text); } catch (e) { console.warn('Skipping ' + path + ': not valid JSON'); continue; }
      if (key.startsWith('pages.')) {
        if (E.RESERVED.includes(key.slice(6))) continue;
        state.raw.pages[key.slice(6)] = obj;
      } else state.raw[key] = obj;
      state.orig[key] = f.text; state.origNorm[key] = JSON.stringify(obj); state.shas[key] = f.sha;
    }
    if (!state.raw.layout || typeof state.raw.layout !== 'object') state.raw.layout = {};
  }

  // Files that differ from what was loaded (or last published).
  function changes() {
    const out = [];
    for (const key of allKeys()) {
      const obj = getKey(key), cur = JSON.stringify(obj);
      if (state.orig[key] == null) {
        if (key === 'layout' && cur === '{}') continue;
        out.push({ key, path: fileOf(key), text: pretty(obj), sha: null });
      } else if (cur !== state.origNorm[key]) {
        out.push({ key, path: fileOf(key), text: pretty(obj), sha: state.shas[key] });
      }
    }
    for (const key of Object.keys(state.orig)) {
      if (key.startsWith('pages.') && !state.raw.pages[key.slice(6)]) out.push({ key, path: fileOf(key), delete: true, sha: state.shas[key] });
    }
    return out;
  }

  /* ---------- drawing the page ---------- */
  function render(keepPlace) {
    let r;
    try {
      state.data = E.prepare(state.raw, state.extras, () => {});
      r = E.renderPage(state.T, state.data, state.page, { raw: state.raw, edit: true });
    } catch (e) {
      console.error(e);
      toast("Couldn't show this page: " + e.message, true);
      return;
    }
    state.r = r;
    const doc = frame.contentDocument;
    if (keepPlace && doc && doc.body && frame.dataset.page === state.page && frame.dataset.ready) {
      const y = frame.contentWindow.scrollY;
      const parsed = new DOMParser().parseFromString(r.html, 'text/html');
      doc.body.innerHTML = parsed.body.innerHTML;
      doc.title = parsed.title;
      afterRender();
      frame.contentWindow.scrollTo(0, y);
    } else {
      frame.dataset.page = state.page;
      delete frame.dataset.ready;
      state.sel = null;
      frame.srcdoc = r.html;
    }
    updateStatus();
  }

  frame.addEventListener('load', () => {
    if (!frame.srcdoc) return;
    frame.dataset.ready = '1';
    setupFrame();
    afterRender();
  });

  const FRAME_CSS = `
[data-ep]{outline:1px dashed transparent;outline-offset:3px;border-radius:2px;cursor:text;transition:outline-color .15s}
main:hover [data-ep],footer:hover [data-ep],header:hover [data-ep]{outline-color:rgba(37,99,235,.25)}
[data-ep]:hover{outline-color:rgba(37,99,235,.9)!important}
[data-ep]:focus{outline:2px solid #2563eb!important;background:rgba(37,99,235,.08)}
[data-ep]:empty{display:inline-block;min-width:4ch}
[data-ep]:empty::before{content:"Type here";opacity:.45;font-style:italic;text-transform:none}
img[data-ea]{cursor:pointer}
a,button,summary,label{cursor:default}
[data-sec]:hover{outline:1px solid rgba(37,99,235,.35);outline-offset:-1px}
.ed-sec{outline:3px solid #2563eb!important;outline-offset:-3px!important}
.ed-sel{outline:3px solid #f59e0b!important;outline-offset:2px!important}
img.ed-sel{outline-offset:-3px!important}
.ed-flash{animation:edflash 1.2s ease}
@keyframes edflash{0%{background-color:rgba(37,99,235,.18)}100%{background-color:transparent}}
.hero img[data-ea]{pointer-events:auto}
`;

  function setupFrame() {
    const doc = frame.contentDocument, win = frame.contentWindow;
    const style = doc.createElement('style');
    style.textContent = FRAME_CSS;
    doc.head.appendChild(style);
    // Never leave the page or send a form while editing.
    doc.addEventListener('click', (ev) => {
      const t = ev.target;
      if (!t.closest('input,textarea,select')) {
        if (t.closest('a,button,summary,label')) ev.preventDefault();
      }
      pick(t, ev.clientX, ev.clientY);
    }, true);
    doc.addEventListener('submit', (ev) => ev.preventDefault(), true);
    doc.addEventListener('focusin', (ev) => {
      if (ev.target.closest && ev.target.closest('[data-ep]')) state.pendingSnap = JSON.stringify(state.raw);
    });
    doc.addEventListener('input', onType);
    doc.addEventListener('paste', (ev) => {
      if (!ev.target.closest || !ev.target.closest('[data-ep]')) return;
      ev.preventDefault();
      const text = (ev.clipboardData || window.clipboardData).getData('text/plain');
      doc.execCommand('insertText', false, text);
    });
    doc.addEventListener('keydown', (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && /^[biu]$/i.test(ev.key)) ev.preventDefault(); // words only, no bold or italics
      if (ev.key === 'Escape') { ev.target.blur && ev.target.blur(); select(null); }
    });
    win.addEventListener('scroll', placeToolbar, { passive: true });
    win.addEventListener('resize', placeToolbar);
  }

  function afterRender() {
    const doc = frame.contentDocument;
    if (!doc || !doc.body) return;
    for (const el of $$('[data-ep]', doc)) {
      el.setAttribute('contenteditable', 'plaintext-only');
      if (el.contentEditable !== 'plaintext-only') el.setAttribute('contenteditable', 'true');
      el.setAttribute('spellcheck', 'true');
    }
    // Photos chosen but not published yet are shown from this device.
    for (const img of $$('img', doc)) {
      const s = img.getAttribute('src') || '';
      const b = state.blobs[s] || state.blobs['/' + s];
      if (b) img.src = b;
    }
    // Keep the same thing picked after the page is redrawn.
    if (state.sel) {
      const s = state.sel;
      const anchor = (s.li && doc.querySelector(`[data-li="${cssEsc(s.li)}"]`)) || (s.sec != null && doc.querySelector(`[data-sec="${s.sec}"]`));
      if (anchor) select({ sec: s.sec, li: s.li && doc.querySelector(`[data-li="${cssEsc(s.li)}"]`) ? s.li : null, img: null, link: null, anchor });
      else select(null);
    } else select(null);
    updatePanel();
  }
  const cssEsc = (s) => String(s).replace(/["\\]/g, '\\$&');

  function textOf(el) {
    let out = '';
    el.childNodes.forEach((n) => {
      if (n.nodeType === 3) out += n.nodeValue;
      else if (n.nodeName === 'BR') out += '\n';
      else if (n.nodeType === 1) {
        const block = /^(DIV|P|LI)$/.test(n.nodeName);
        if (block && out && !out.endsWith('\n')) out += '\n';
        out += textOf(n);
      }
    });
    return out;
  }

  function onType(ev) {
    const el = ev.target.closest && ev.target.closest('[data-ep]');
    if (!el) return;
    if (state.pendingSnap) { pushHistory(state.pendingSnap); state.pendingSnap = null; }
    const v = textOf(el).replace(/\u00a0/g, ' ').replace(/\r/g, '').replace(/\n$/, '');
    E.setPath(state.raw, el.dataset.ep, v);
    for (const o of $$('[data-ep]', frame.contentDocument)) if (o !== el && o.dataset.ep === el.dataset.ep) o.textContent = v;
    changed();
  }

  /* ---------- picking things on the page ---------- */
  function eaOf(el) {
    const o = {};
    String(el.getAttribute('data-ea') || '').split('|').forEach((x) => { const i = x.indexOf(':'); if (i > 0) o[x.slice(0, i)] = x.slice(i + 1); });
    return o;
  }

  function pick(t, x, y) {
    const doc = frame.contentDocument;
    let img = null;
    if (!t.closest('[data-ep]')) {
      if (t.matches('img[data-ea]')) img = t;
      else for (const el of doc.elementsFromPoint(x, y)) { if (el.matches('img[data-ea]') && eaOf(el).src) { img = el; break; } }
    }
    const link = t.closest('[data-ea]') && eaOf(t.closest('[data-ea]')).href ? t.closest('[data-ea]') : null;
    const li = (img || t).closest('[data-li]');
    const sec = (img || t).closest('[data-sec]');
    if (!sec && !li && !img && !link) { select(null); return; }
    select({
      sec: sec ? +sec.dataset.sec : null,
      li: li ? li.dataset.li : null,
      img: img && eaOf(img).src ? img : null,
      link: link,
      anchor: img || link || li || sec,
    });
  }

  function select(sel) {
    const doc = frame.contentDocument;
    if (doc) $$('.ed-sel,.ed-sec', doc).forEach((el) => el.classList.remove('ed-sel', 'ed-sec'));
    state.sel = sel;
    state.anchor = sel ? sel.anchor : null;
    if (sel && doc) {
      const secEl = sel.sec != null ? doc.querySelector(`[data-sec="${sel.sec}"]`) : null;
      if (secEl) secEl.classList.add('ed-sec');
      const inner = sel.img || sel.link || (sel.li && doc.querySelector(`[data-li="${cssEsc(sel.li)}"]`));
      if (inner && inner !== secEl) inner.classList.add('ed-sel');
    }
    drawToolbar();
    $$('#sec-list li').forEach((li) => li.classList.toggle('on', sel != null && sel.sec != null && +li.dataset.i === sel.sec));
  }

  const ITEM_NAMES = { cards: 'Card', paragraphs: 'Paragraph', buttons: 'Button', features: 'Line', faqs: 'Question', points: 'Point',
    items: 'Point', photos: 'Photo', plans: 'Plan', details: 'Line', sections: 'Row', people: 'Person', fields: 'Question', options: 'Choice',
    affiliates: 'Name', class_types: 'Class', blocks: 'Point', achievements: 'Line', owner_photos: 'Photo', owners_paragraphs: 'Paragraph', bullets: 'Line' };
  function itemName(path) {
    const parts = path.split('.');
    return ITEM_NAMES[parts[parts.length - 2]] || 'Item';
  }

  function drawToolbar() {
    const s = state.sel;
    if (!s) { toolbar.hidden = true; return; }
    const g = [];
    if (s.img) g.push(['Photo', [['Replace photo', () => replacePhoto(eaOf(s.img).src)], eaOf(s.img).alt ? ['Describe', () => describePhoto(eaOf(s.img).alt)] : null]]);
    if (s.link) g.push(['Link', [['Change where it goes', () => changeLink(eaOf(s.link).href)]]]);
    if (s.li) {
      const { arr, i } = listOf(s.li);
      g.push([itemName(s.li), [
        ['Copy', () => itemCopy(s.li), 'Add a copy of this ' + itemName(s.li).toLowerCase()],
        ['↑', () => itemMove(s.li, -1), 'Move earlier', i === 0],
        ['↓', () => itemMove(s.li, 1), 'Move later', !arr || i >= arr.length - 1],
        ['Delete', () => itemDelete(s.li)],
      ]]);
    }
    if (s.sec != null) {
      const lay = layoutNow(), item = lay[s.sec];
      const info = blockInfo(item);
      const btns = [
        ['↑', () => secMove(s.sec, -1), 'Move this section up', s.sec === 0],
        ['↓', () => secMove(s.sec, 1), 'Move this section down', s.sec >= lay.length - 1],
      ];
      if (info) btns.push(['Copy', () => secCopy(s.sec), 'Add a copy of this section']);
      btns.push(['Delete', () => secDelete(s.sec)], ['+ Add section', () => addSectionModal(s.sec + 1), 'Add a new section under this one']);
      for (const tg of (info && info.toggles) || []) btns.push([(item[tg.key] ? '✓ ' : '') + tg.label, () => secToggle(s.sec, tg.key), '', false, !!item[tg.key]]);
      g.push(['Section', btns]);
    }
    toolbar.innerHTML = '';
    for (const [label, btns] of g) {
      const grp = document.createElement('div');
      grp.className = 'grp';
      grp.innerHTML = `<span class="lbl">${esc(label)}</span>`;
      for (const b of btns) {
        if (!b) continue;
        const [text, fn, title, disabled, on] = b;
        const el = document.createElement('button');
        el.type = 'button'; el.textContent = text;
        if (title) el.title = title;
        if (disabled) el.disabled = true;
        if (on) el.classList.add('on');
        el.addEventListener('click', (ev) => { ev.preventDefault(); fn(); });
        grp.appendChild(el);
      }
      toolbar.appendChild(grp);
    }
    toolbar.hidden = false;
    placeToolbar();
  }

  function placeToolbar() {
    const el = state.anchor;
    if (toolbar.hidden) return;
    if (!el || !el.isConnected) { toolbar.hidden = true; return; }
    const fr = frame.getBoundingClientRect(), sr = stage.getBoundingClientRect(), r = el.getBoundingClientRect();
    const h = toolbar.offsetHeight, w = toolbar.offsetWidth;
    const ox = fr.left - sr.left, oy = fr.top - sr.top;
    // Keep clear of the site's own menu bar, which stays at the top as you scroll.
    let minY = 0;
    const hd = frame.contentDocument && frame.contentDocument.querySelector('.header');
    if (hd && /sticky|fixed/.test(frame.contentWindow.getComputedStyle(hd).position)) minY = Math.max(0, hd.getBoundingClientRect().bottom);
    let top = oy + r.top - h - 8;
    if (top < oy + minY + 4) top = oy + Math.max(r.top, minY) + 8;
    top = Math.min(Math.max(top, oy + 4), oy + fr.height - h - 8);
    let left = ox + Math.max(r.left, 0);
    left = Math.min(Math.max(left, ox + 4), ox + fr.width - w - 8);
    toolbar.style.top = top + 'px';
    toolbar.style.left = Math.max(left, 4) + 'px';
  }
  window.addEventListener('resize', placeToolbar);

  /* ---------- lists (cards, paragraphs, buttons…) ---------- */
  function listOf(path) {
    const parts = path.split('.');
    const i = +parts.pop();
    const arrPath = parts.join('.');
    const arr = E.getPath(state.raw, arrPath);
    return { arr: Array.isArray(arr) ? arr : null, i, arrPath };
  }
  function itemCopy(path) {
    const { arr, i, arrPath } = listOf(path);
    if (!arr) return;
    pushHistory();
    arr.splice(i + 1, 0, clone(arr[i]));
    state.sel = Object.assign({}, state.sel, { li: arrPath + '.' + (i + 1), img: null, link: null });
    changed(true);
    flash(`[data-li="${cssEsc(arrPath + '.' + (i + 1))}"]`);
  }
  function itemMove(path, d) {
    const { arr, i, arrPath } = listOf(path);
    const j = i + d;
    if (!arr || j < 0 || j >= arr.length) return;
    pushHistory();
    const [x] = arr.splice(i, 1);
    arr.splice(j, 0, x);
    state.sel = Object.assign({}, state.sel, { li: arrPath + '.' + j, img: null, link: null });
    changed(true);
  }
  function itemDelete(path) {
    const { arr, i } = listOf(path);
    if (!arr) return;
    if (arr.length <= 1) { toast(`That's the last ${itemName(path).toLowerCase()} here, so it can't go. To remove all of them, delete the whole section.`, true); return; }
    pushHistory();
    arr.splice(i, 1);
    state.sel = state.sel && state.sel.sec != null ? { sec: state.sel.sec } : null;
    changed(true);
    toast(`${itemName(path)} deleted.`, false, true);
  }

  /* ---------- sections ---------- */
  function layoutNow() {
    const arr = E.getPath(state.raw, state.r.layoutPath);
    return Array.isArray(arr) ? arr : state.r.builtins.map((b) => '@' + b.name);
  }
  function layoutForChange() {
    let arr = E.getPath(state.raw, state.r.layoutPath);
    if (!Array.isArray(arr)) {
      arr = state.r.builtins.map((b) => '@' + b.name);
      E.setPath(state.raw, state.r.layoutPath, arr);
    }
    return arr;
  }
  function blockInfo(item) {
    return item && typeof item === 'object' ? state.T.library.blocks.find((b) => b.type === item.type) : null;
  }
  function secLabel(item) {
    if (typeof item === 'string') {
      const b = state.r.builtins.find((x) => '@' + x.name === item);
      return { name: b ? b.label : item, sub: 'Part of this page' };
    }
    const info = blockInfo(item);
    return { name: info ? info.label : 'Section', sub: String(item.title || item.form_heading || item.text || '').replace(/\s+/g, ' ').slice(0, 60) };
  }
  function secMove(i, d) {
    const arr = layoutForChange(), j = i + d;
    if (j < 0 || j >= arr.length) return;
    pushHistory();
    const [x] = arr.splice(i, 1);
    arr.splice(j, 0, x);
    state.sel = { sec: j };
    changed(true);
    scrollToSec(j);
  }
  function secMoveTo(i, j) {
    const arr = layoutForChange();
    if (i === j) return;
    pushHistory();
    const [x] = arr.splice(i, 1);
    arr.splice(j, 0, x);
    state.sel = { sec: j };
    changed(true);
    scrollToSec(j);
  }
  function secCopy(i) {
    const arr = layoutForChange();
    pushHistory();
    arr.splice(i + 1, 0, clone(arr[i]));
    state.sel = { sec: i + 1 };
    changed(true);
    scrollToSec(i + 1);
  }
  function secDelete(i) {
    const arr = layoutForChange();
    const what = secLabel(arr[i]).name;
    pushHistory();
    arr.splice(i, 1);
    state.sel = null;
    changed(true);
    toast(`"${what}" removed from this page.`, false, true);
  }
  function secToggle(i, key) {
    const arr = layoutForChange();
    pushHistory();
    arr[i][key] = !arr[i][key];
    changed(true);
  }
  function secPutBack(name) {
    const arr = layoutForChange();
    pushHistory();
    // Put it back where it was in the page's own order, as near as possible.
    const order = state.r.builtins.map((b) => '@' + b.name);
    const want = order.indexOf(name);
    let at = arr.length;
    for (let k = 0; k < arr.length; k++) {
      const o = order.indexOf(arr[k]);
      if (o > want) { at = k; break; }
    }
    arr.splice(at, 0, name);
    state.sel = { sec: at };
    changed(true);
    scrollToSec(at);
  }
  function secAdd(type, at) {
    const info = state.T.library.blocks.find((b) => b.type === type);
    const arr = layoutForChange();
    if (at == null || at > arr.length) at = arr.length;
    pushHistory();
    arr.splice(at, 0, Object.assign({ type }, clone(info.defaults)));
    state.sel = { sec: at };
    changed(true);
    scrollToSec(at);
  }
  function scrollToSec(i) {
    setTimeout(() => {
      const el = frame.contentDocument && frame.contentDocument.querySelector(`[data-sec="${i}"]`);
      if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); el.classList.add('ed-flash'); }
      setTimeout(placeToolbar, 450);
    }, 30);
  }
  function flash(selector) {
    setTimeout(() => {
      const el = frame.contentDocument && frame.contentDocument.querySelector(selector);
      if (el) el.classList.add('ed-flash');
    }, 30);
  }

  /* ---------- the Sections panel ---------- */
  function updatePanel() {
    if (!state.r) return;
    const list = $('#sec-list'), lay = layoutNow(), doc = frame.contentDocument;
    list.innerHTML = '';
    lay.forEach((item, i) => {
      const { name, sub } = secLabel(item);
      const shown = !doc || !frame.dataset.ready || doc.querySelector(`[data-sec="${i}"]`);
      const li = document.createElement('li');
      li.dataset.i = i;
      li.draggable = true;
      li.innerHTML = `<span class="grip" aria-hidden="true">⠿</span><span class="name">${esc(name)}<small>${esc(shown ? sub : 'Empty, so not shown')}</small></span>` +
        `<button type="button" data-a="up" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button><button type="button" data-a="down" title="Move down" ${i === lay.length - 1 ? 'disabled' : ''}>↓</button><button type="button" data-a="del" title="Remove">✕</button>`;
      if (state.sel && state.sel.sec === i) li.classList.add('on');
      list.appendChild(li);
    });
    const removed = state.r.builtins.filter((b) => !lay.includes('@' + b.name));
    $('#removed').hidden = !removed.length;
    $('#removed-list').innerHTML = removed.map((b) => `<li><span class="name">${esc(b.label)}</span><button type="button" data-back="@${esc(b.name)}">Put back</button></li>`).join('');
  }

  function bindPanel() {
    const list = $('#sec-list');
    list.addEventListener('click', (ev) => {
      const li = ev.target.closest('li');
      if (!li) return;
      const i = +li.dataset.i, a = ev.target.closest('button') && ev.target.closest('button').dataset.a;
      if (a === 'up') secMove(i, -1);
      else if (a === 'down') secMove(i, 1);
      else if (a === 'del') secDelete(i);
      else {
        const el = frame.contentDocument.querySelector(`[data-sec="${i}"]`);
        if (el) { select({ sec: i, anchor: el }); el.scrollIntoView({ behavior: 'smooth', block: 'start' }); setTimeout(placeToolbar, 450); }
      }
    });
    let from = null;
    list.addEventListener('dragstart', (ev) => {
      const li = ev.target.closest('li'); if (!li) return;
      from = +li.dataset.i; li.classList.add('drag');
      ev.dataTransfer.effectAllowed = 'move';
      try { ev.dataTransfer.setData('text/plain', String(from)); } catch (e) { /* old browsers */ }
    });
    list.addEventListener('dragend', () => { from = null; $$('#sec-list li').forEach((l) => l.classList.remove('drag', 'over-top', 'over-bottom')); });
    list.addEventListener('dragover', (ev) => {
      const li = ev.target.closest('li'); if (!li || from == null) return;
      ev.preventDefault();
      const r = li.getBoundingClientRect(), top = ev.clientY < r.top + r.height / 2;
      $$('#sec-list li').forEach((l) => l.classList.remove('over-top', 'over-bottom'));
      li.classList.add(top ? 'over-top' : 'over-bottom');
    });
    list.addEventListener('drop', (ev) => {
      const li = ev.target.closest('li'); if (!li || from == null) return;
      ev.preventDefault();
      const r = li.getBoundingClientRect(), top = ev.clientY < r.top + r.height / 2;
      let to = +li.dataset.i + (top ? 0 : 1);
      if (to > from) to--;
      const f = from; from = null;
      secMoveTo(f, to);
    });
    $('#removed-list').addEventListener('click', (ev) => { const b = ev.target.closest('[data-back]'); if (b) secPutBack(b.dataset.back); });
    $('#btn-add').addEventListener('click', () => addSectionModal(state.sel && state.sel.sec != null ? state.sel.sec + 1 : null));
    $('[data-close-panel]').addEventListener('click', () => togglePanel(false));
  }
  function togglePanel(on) {
    const p = $('#panel');
    p.hidden = on == null ? !p.hidden : !on;
    $('#btn-sections').classList.toggle('on', !p.hidden);
    setTimeout(placeToolbar, 50);
  }

  /* ---------- pop-up windows ---------- */
  function openModal(html, onReady) {
    const sheet = $('.sheet', modal);
    sheet.innerHTML = html;
    modal.hidden = false;
    const close = () => { modal.hidden = true; sheet.innerHTML = ''; };
    $$('[data-cancel]', sheet).forEach((b) => b.addEventListener('click', close));
    if (onReady) onReady(sheet, close);
    const first = $('input,select,textarea,button.choice', sheet);
    if (first) first.focus();
    return close;
  }
  modal.addEventListener('click', (ev) => { if (ev.target === modal) { modal.hidden = true; } });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !modal.hidden) modal.hidden = true;
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'z' && !ev.shiftKey && document.activeElement === document.body) { ev.preventDefault(); undo(); }
  });

  function addSectionModal(at) {
    const blocks = state.T.library.blocks;
    openModal(`<h2 id="modal-title">Add a section</h2><p class="sub">It goes ${at == null ? 'at the bottom of the page' : 'under the section you picked'}. You can change the words and photos straight after.</p>
      <div class="choices">${blocks.map((b) => `<button type="button" class="choice" data-type="${esc(b.type)}"><i class="pv-${esc(b.type)}"></i><b>${esc(b.label)}</b><span>${esc(b.description)}</span></button>`).join('')}</div>
      <div class="row"><button type="button" data-cancel>Cancel</button></div>`, (sheet, close) => {
      sheet.addEventListener('click', (ev) => {
        const c = ev.target.closest('.choice');
        if (!c) return;
        close();
        secAdd(c.dataset.type, at);
      });
    });
  }

  function pageOptions(current) {
    const pages = E.pageList(state.data).filter((p) => E.isLive(state.data, p.id) || p.id === state.page);
    const opts = pages.map((p) => `<option value="${esc(p.file)}"${p.file === current ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
    return opts;
  }

  function changeLink(path) {
    const cur = String(E.getPath(state.raw, path) || '');
    const pages = E.pageList(state.data).map((p) => p.file);
    const onSite = pages.includes(cur);
    openModal(`<h2 id="modal-title">Where should this go?</h2>
      <label class="f"><span>A page on this website</span><select id="lk-page"><option value="">Somewhere else (type it below)</option>${pageOptions(onSite ? cur : '')}</select></label>
      <label class="f"><span>Or a web address</span><input type="text" id="lk-url" value="${esc(onSite ? '' : cur)}" placeholder="https://… or an email address"><small>For example a WodBoard link, an Instagram post, or info@hybridhubnqy.net</small></label>
      <div class="row"><button type="button" data-cancel>Cancel</button><button type="button" class="primary" id="lk-ok">Done</button></div>`, (sheet, close) => {
      const sel = $('#lk-page', sheet), url = $('#lk-url', sheet);
      sel.addEventListener('change', () => { if (sel.value) url.value = ''; });
      url.addEventListener('input', () => { if (url.value) sel.value = ''; });
      $('#lk-ok', sheet).addEventListener('click', () => {
        let v = sel.value || url.value.trim();
        if (!v) { url.focus(); return; }
        if (!sel.value) {
          if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) v = 'mailto:' + v;
          else if (/^www\./i.test(v) || /^[a-z0-9-]+\.[a-z]{2,}(\/|$)/i.test(v)) v = 'https://' + v;
          if (/^\s*javascript:/i.test(v)) { toast("That isn't a web address.", true); return; }
        }
        close();
        if (v === cur) return;
        pushHistory();
        E.setPath(state.raw, path, v);
        changed(true);
      });
    });
  }

  function describePhoto(path) {
    const cur = String(E.getPath(state.raw, path) || '');
    openModal(`<h2 id="modal-title">Describe this photo</h2><p class="sub">A few words about what's in it. Google and people using screen readers see this. It doesn't show on the page.</p>
      <label class="f"><span>Description</span><input type="text" id="alt" value="${esc(cur)}" maxlength="160"></label>
      <div class="row"><button type="button" data-cancel>Cancel</button><button type="button" class="primary" id="alt-ok">Done</button></div>`, (sheet, close) => {
      $('#alt-ok', sheet).addEventListener('click', () => {
        const v = $('#alt', sheet).value.trim();
        close();
        if (v === cur) return;
        pushHistory();
        E.setPath(state.raw, path, v);
        changed(false);
      });
    });
  }

  /* ---------- photos ---------- */
  function chooseFile() {
    return new Promise((resolve) => {
      const input = $('#file');
      input.value = '';
      input.onchange = () => resolve(input.files[0] || null);
      input.click();
    });
  }
  // Photos are made smaller on this device before they're saved, so the site stays quick.
  async function shrink(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } catch (e) {
      bmp = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
    }
    const max = 2000, w = bmp.width, h = bmp.height, k = Math.min(1, max / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.84));
    const b64 = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(blob); });
    return { blob, b64 };
  }
  async function replacePhoto(path) {
    const file = await chooseFile();
    if (!file) return;
    if (!/^image\//.test(file.type) && !/\.(jpe?g|png|webp|heic|gif)$/i.test(file.name)) { toast('Please choose a photo.', true); return; }
    toast('Getting the photo ready…');
    let out;
    try { out = await shrink(file); } catch (e) { toast("Couldn't open that photo. Try a JPEG or PNG.", true); return; }
    const d = new Date(), pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const name = `images/uploads/${stamp}-${slugify(file.name.replace(/\.\w+$/, '')) || 'photo'}.jpg`;
    state.uploads[name] = out.b64;
    state.blobs['/' + name] = state.blobs[name] = URL.createObjectURL(out.blob);
    pushHistory();
    E.setPath(state.raw, path, '/' + name);
    changed(true);
    toast('Photo swapped. Press Publish to put it on the site.');
  }

  /* ---------- pages ---------- */
  function fillPages() {
    const sel = $('#page');
    state.data = E.prepare(state.raw, state.extras, () => {});
    const list = E.pageList(state.data);
    const custom = list.filter((p) => p.kind === 'custom'), main = list.filter((p) => p.kind !== 'custom');
    sel.innerHTML = `<optgroup label="Pages">${main.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}${E.isLive(state.data, p.id) ? '' : ' (hidden)'}</option>`).join('')}</optgroup>` +
      (custom.length ? `<optgroup label="Pages you've added">${custom.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</optgroup>` : '');
    if (!list.some((p) => p.id === state.page)) state.page = 'index';
    sel.value = state.page;
  }
  function showPage(id) {
    state.page = id;
    $('#page').value = id;
    history.replaceState(null, '', '#' + encodeURIComponent(id));
    select(null);
    render(false);
  }
  function pageKey(id) {
    if (id.startsWith('p:')) return 'pages.' + id.slice(2);
    if (E.LANDINGS[id]) return E.LANDINGS[id];
    return id === 'index' ? 'home' : id;
  }

  function newPageModal() {
    const tpls = state.T.library.templates;
    openModal(`<h2 id="modal-title">Add a page</h2><p class="sub">Pick a starting layout. You can change everything on it afterwards.</p>
      <label class="f"><span>Page name</span><input type="text" id="np-name" maxlength="60" placeholder="For example: Summer challenge"><small id="np-url">&nbsp;</small></label>
      <div class="choices">${tpls.map((t, i) => `<button type="button" class="choice${i === 0 ? ' on' : ''}" data-i="${i}"><b>${esc(t.name)}</b><span>${esc(t.description)}</span></button>`).join('')}</div>
      <label class="check"><input type="checkbox" id="np-menu"><span>Show it in the menu at the top and bottom of every page</span></label>
      <div class="row"><button type="button" data-cancel>Cancel</button><button type="button" class="primary" id="np-ok">Add page</button></div>`, (sheet, close) => {
      let tpl = 0;
      const name = $('#np-name', sheet), url = $('#np-url', sheet);
      const base = String((state.data.site && state.data.site.site_url) || '').replace(/^https?:\/\//, '').replace(/\/+$/, '') || 'the site';
      const check = () => {
        const slug = slugify(name.value);
        if (!slug) { url.textContent = ' '; return null; }
        if (E.RESERVED.includes(slug) || state.raw.pages[slug]) { url.textContent = 'That name is taken. Try another.'; return null; }
        url.textContent = `Its address will be ${base}/${slug}.html`;
        return slug;
      };
      name.addEventListener('input', check);
      sheet.addEventListener('click', (ev) => {
        const c = ev.target.closest('.choice');
        if (!c) return;
        tpl = +c.dataset.i;
        $$('.choice', sheet).forEach((x) => x.classList.toggle('on', x === c));
      });
      $('#np-ok', sheet).addEventListener('click', () => {
        const slug = check();
        if (!slug) { name.focus(); if (!name.value.trim()) url.textContent = 'Give the page a name first.'; return; }
        const sections = tpls[tpl].sections.map((s) => {
          const o = typeof s === 'string' ? { type: s } : s;
          const info = state.T.library.blocks.find((b) => b.type === o.type);
          return Object.assign({ type: o.type }, clone(info.defaults), clone(o));
        });
        if (sections[0] && 'title' in sections[0]) sections[0].title = name.value.trim();
        pushHistory();
        state.raw.pages[slug] = { title: name.value.trim(), seo_description: '', show_in_menu: $('#np-menu', sheet).checked, hidden: false, sections };
        close();
        fillPages();
        changed(false);
        showPage('p:' + slug);
        toast('Page added. Change the words and photos, then press Publish.');
      });
    });
  }

  function settingsModal() {
    const id = state.page, key = pageKey(id), obj = getKey(key);
    const custom = id.startsWith('p:'), hideable = id === 'coaching' || id === 'news';
    const nm = (E.pageList(state.data).find((p) => p.id === id) || {}).name || id;
    openModal(`<h2 id="modal-title">${esc(nm)}: page settings</h2>
      ${custom ? `<label class="f"><span>Page name</span><input type="text" id="ps-title" value="${esc(obj.title || '')}" maxlength="60"><small>Shown in the browser tab, on Google and in the menu.</small></label>` : ''}
      <label class="f"><span>Google description</span><textarea id="ps-desc" rows="3" maxlength="300" placeholder="One or two sentences about this page">${esc(obj.seo_description || '')}</textarea><small>What Google shows under the page's name. If it's empty, the site's general description is used.</small></label>
      ${custom ? `<label class="check"><input type="checkbox" id="ps-menu"${obj.show_in_menu ? ' checked' : ''}><span>Show it in the menu at the top and bottom of every page</span></label>
        <label class="check"><input type="checkbox" id="ps-hidden"${obj.hidden ? ' checked' : ''}><span>Keep it off Google (people can still open it with the link)</span></label>` : ''}
      ${hideable ? `<label class="check"><input type="checkbox" id="ps-live"${obj.live ? ' checked' : ''}><span>Page is live (shown in the menu and on Google)</span></label>` : ''}
      <div class="row">${custom ? '<button type="button" class="danger left" id="ps-del">Delete this page</button>' : ''}<button type="button" data-cancel>Cancel</button><button type="button" class="primary" id="ps-ok">Done</button></div>`, (sheet, close) => {
      $('#ps-ok', sheet).addEventListener('click', () => {
        pushHistory();
        const desc = $('#ps-desc', sheet).value.trim();
        if (desc || obj.seo_description != null) obj.seo_description = desc;
        if (custom) {
          obj.title = $('#ps-title', sheet).value.trim() || obj.title;
          obj.show_in_menu = $('#ps-menu', sheet).checked;
          obj.hidden = $('#ps-hidden', sheet).checked;
        }
        if (hideable) obj.live = $('#ps-live', sheet).checked;
        close();
        fillPages();
        changed(true);
      });
      const del = $('#ps-del', sheet);
      if (del) del.addEventListener('click', () => {
        if (!del.dataset.sure) { del.dataset.sure = '1'; del.textContent = 'Yes, delete it'; return; }
        pushHistory();
        delete state.raw.pages[id.slice(2)];
        // Links to it from other pages would break, so say so.
        close();
        fillPages();
        changed(false);
        showPage('index');
        toast('Page deleted. Press Publish to take it off the site. Check no buttons still link to it.', false, true);
      });
    });
  }

  /* ---------- undo, drafts and status ---------- */
  function pushHistory(snap) {
    state.history.push(snap || JSON.stringify(state.raw));
    if (state.history.length > 200) state.history.shift();
    $('#btn-undo').disabled = false;
  }
  function undo() {
    const snap = state.history.pop();
    $('#btn-undo').disabled = !state.history.length;
    if (!snap) return;
    state.raw = JSON.parse(snap);
    state.pendingSnap = null;
    const exists = !state.page.startsWith('p:') || state.raw.pages[state.page.slice(2)];
    fillPages();
    if (!exists) showPage('index'); else render(true);
    saveDraft();
  }

  let draftTimer = null;
  function changed(redraw) {
    if (redraw) render(true);
    updateStatus();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, 400);
  }
  function updateStatus() {
    if (!state.raw) return;
    const n = changes().length;
    const s = $('#status');
    s.textContent = n ? `Not published yet` : 'Everything is published';
    s.classList.toggle('dirty', !!n);
    $('#btn-publish').disabled = !n || state.publishing;
    $('#btn-settings').disabled = false;
  }
  // Unpublished changes are kept on this device, so closing the tab doesn't lose them.
  function saveDraft() {
    try {
      if (!changes().length) { localStorage.removeItem(DRAFT); return; }
      const used = Object.keys(state.uploads).filter((p) => JSON.stringify(state.raw).indexOf(p) > -1);
      const uploads = {};
      for (const p of used) uploads[p] = state.uploads[p];
      localStorage.setItem(DRAFT, JSON.stringify({ shas: state.shas, raw: state.raw, uploads, page: state.page, at: Date.now() }));
    } catch (e) {
      if (!state.warnedDraft) { state.warnedDraft = true; toast("This device is out of room to keep a backup of your changes. Publish soon so you don't lose them.", true); }
    }
  }
  function draftKeys(raw) {
    return Object.keys(raw || {}).filter((k) => k !== 'pages').concat(Object.keys((raw && raw.pages) || {}).map((x) => 'pages.' + x));
  }
  function getIn(raw, key) { return key.startsWith('pages.') ? (raw.pages || {})[key.slice(6)] : raw[key]; }
  function setIn(raw, key, v) {
    const box = key.startsWith('pages.') ? raw.pages : raw, k = key.startsWith('pages.') ? key.slice(6) : key;
    if (v === undefined) delete box[k]; else box[k] = v;
  }
  // Bring back changes from last time. A file that was changed somewhere else since is left as it is now,
  // so nobody's work is overwritten; everything else comes back.
  function restoreDraft() {
    let d;
    try { d = JSON.parse(localStorage.getItem(DRAFT) || 'null'); } catch (e) { d = null; }
    if (!d || !d.raw) return;
    if (!d.raw.pages) d.raw.pages = {};
    const keys = new Set(Object.keys(state.shas).concat(Object.keys(d.shas || {}), draftKeys(d.raw), draftKeys(state.raw)));
    const lost = [];
    let restored = 0;
    for (const key of keys) {
      const dv = getIn(d.raw, key), fv = getIn(state.raw, key);
      if (JSON.stringify(dv) === JSON.stringify(fv)) continue;
      if (((d.shas || {})[key] || null) === (state.shas[key] || null)) { setIn(state.raw, key, dv === undefined ? undefined : dv); restored++; }
      else lost.push(key);
    }
    for (const p of Object.keys(d.uploads || {})) {
      state.uploads[p] = d.uploads[p];
      const bin = atob(d.uploads[p]), arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      state.blobs['/' + p] = state.blobs[p] = URL.createObjectURL(new Blob([arr], { type: 'image/jpeg' }));
    }
    if (!state.raw.layout) state.raw.layout = {};
    if (lost.length) {
      notice(`Your changes to ${lost.map(friendly).join(', ')} couldn't be kept, because someone changed ${lost.length > 1 ? 'them' : 'it'} somewhere else since. Please make those changes again.`);
    }
    if (!changes().length) { localStorage.removeItem(DRAFT); return; }
    if (restored) {
      notice('Your changes from last time are still here. They aren\'t on the site until you press Publish.', 'Throw them away', () => {
        localStorage.removeItem(DRAFT);
        location.reload();
      });
    }
    saveDraft();
  }

  async function publish() {
    const ch = changes();
    if (!ch.length || state.publishing) return;
    if (document.activeElement) document.activeElement.blur();
    state.publishing = true;
    const btn = $('#btn-publish');
    btn.disabled = true; btn.textContent = 'Publishing…';
    const all = JSON.stringify(state.raw);
    const uploads = Object.keys(state.uploads).filter((p) => all.indexOf('/' + p) > -1);
    const names = Array.from(new Set(ch.map((c) => friendly(c.key))));
    try {
      const res = await api('/api/publish', {
        method: 'POST',
        body: JSON.stringify({
          message: 'Website edit: ' + names.join(', '),
          changes: ch.map((c) => c.delete ? { path: c.path, delete: true, sha: c.sha } : { path: c.path, text: c.text, sha: c.sha })
            .concat(uploads.map((p) => ({ path: p, base64: state.uploads[p] }))),
        }),
      });
      for (const c of ch) {
        if (c.delete) { delete state.orig[c.key]; delete state.origNorm[c.key]; delete state.shas[c.key]; }
        else { state.orig[c.key] = c.text; state.origNorm[c.key] = JSON.stringify(JSON.parse(c.text)); state.shas[c.key] = res.files[c.path]; }
      }
      for (const p of uploads) delete state.uploads[p];
      localStorage.removeItem(DRAFT);
      const live = (E.pageList(state.data).find((p) => p.id === state.page) || {}).file;
      const site = String(state.data.site.site_url || '').replace(/\/+$/, '');
      toast(`Published. The site shows your changes in about a minute.${site && live ? ` <a href="${esc(site + '/' + (live === 'index.html' ? '' : live))}" target="_blank" rel="noopener">See the live page</a>` : ''}`, false, false, true);
    } catch (e) {
      if (e.status === 409) {
        saveDraft();
        const what = e.body && e.body.path ? friendly(keyOf(e.body.path) || '') || 'this page' : 'this page';
        toast(`Someone else changed ${what} since you opened the editor, so nothing was published yet. Reload the page: your other changes are kept, but your changes to ${what} will need making again.`, true, true);
      } else toast("Couldn't publish: " + e.message, true, true);
    } finally {
      state.publishing = false;
      btn.textContent = 'Publish';
      updateStatus();
    }
  }
  function friendly(key) {
    if (!key) return '';
    if (key.startsWith('pages.')) return ((state.raw.pages[key.slice(6)] || {}).title || key.slice(6)) + ' page';
    const names = { home: 'Home', site: 'Site settings', layout: 'Page sections', hyrox: 'HYROX page', visitors: 'Visiting Newquay page', settings: 'Technical settings' };
    return names[key] || E.NAMES[key] || key;
  }

  /* ---------- messages ---------- */
  let toastTimer = null;
  function toast(msg, bad, withUndo, html) {
    const t = $('#toast');
    t.className = 'toast' + (bad ? ' bad' : '');
    t.innerHTML = html ? msg : esc(msg);
    if (withUndo && state.history.length && !bad) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = 'Undo'; b.style.marginLeft = '12px';
      b.addEventListener('click', () => { undo(); t.hidden = true; });
      t.appendChild(b);
    }
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, bad ? 12000 : 6000);
  }
  function notice(msg, action, fn) {
    const n = document.createElement('div');
    n.className = 'notice';
    n.innerHTML = `<span>${esc(msg)}</span>`;
    if (action) { const b = document.createElement('button'); b.type = 'button'; b.textContent = action; b.addEventListener('click', fn); n.appendChild(b); }
    const x = document.createElement('button'); x.type = 'button'; x.textContent = 'OK'; x.addEventListener('click', () => n.remove()); n.appendChild(x);
    document.body.insertBefore(n, $('.main'));
  }
  function blocked(e) {
    const signedOut = e.status === 401 || e.status === 403;
    document.body.innerHTML = `<div class="blocked"><h1>${signedOut ? "You're not logged in as an editor" : "The editor couldn't start"}</h1><p>${esc(e.message)}</p>
      ${signedOut ? '<p>If you should be able to edit the website, ask whoever looks after it to add your email address.</p>' : ''}<button type="button" class="primary" onclick="location.reload()">Try again</button></div>`;
  }

  /* ---------- start ---------- */
  function bind() {
    $('#page').addEventListener('change', (ev) => showPage(ev.target.value));
    $('#btn-sections').addEventListener('click', () => togglePanel());
    $('#btn-newpage').addEventListener('click', newPageModal);
    $('#btn-settings').addEventListener('click', settingsModal);
    $('#btn-undo').addEventListener('click', undo);
    $('#btn-publish').addEventListener('click', publish);
    $('#btn-view').addEventListener('click', () => {
      const on = stage.classList.toggle('phone');
      $('#btn-view').textContent = on ? 'Computer view' : 'Phone view';
      setTimeout(placeToolbar, 250);
    });
    $('[data-close-tip]').addEventListener('click', () => { $('#tip').hidden = true; try { localStorage.setItem('hh-editor-tip', '1'); } catch (e) { /* fine */ } });
    window.addEventListener('beforeunload', (ev) => { if (state.raw && changes().length) { saveDraft(); ev.preventDefault(); ev.returnValue = ''; } });
    bindPanel();
  }

  async function start() {
    try {
      const [eng, content] = await Promise.all([
        fetch('/_edit/engine.json', { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error("Couldn't load the editor (" + r.status + ')'); return r.json(); }),
        api('/api/content'),
      ]);
      state.T = eng.T;
      state.extras = eng.extras || {};
      loadContent(content);
    } catch (e) {
      console.error(e);
      blocked(e);
      return;
    }
    restoreDraft();
    const want = decodeURIComponent(location.hash.slice(1) || '');
    if (want) state.page = want;
    fillPages();
    bind();
    for (const b of $$('.bar button, #page')) b.disabled = false;
    $('#btn-undo').disabled = true;
    if (window.innerWidth > 1000) togglePanel(true);
    showPage(state.page);
    try { if (!localStorage.getItem('hh-editor-tip')) $('#tip').hidden = false; } catch (e) { $('#tip').hidden = false; }
  }
  start();
})();
