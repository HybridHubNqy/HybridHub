/* Hybrid Hub page engine: turns the content files into finished pages.
   Shared by build.js (which publishes the site) and the on-page editor (which shows the same pages live
   while the owners edit), so both always look exactly the same.

   Template tags (a small subset of Mustache):
     {{name}}               text, made safe for HTML (line breaks become <br>)
     {{#name}}…{{/name}}    repeat for each item of a list, or show if true
     {{^name}}…{{/name}}    show if empty or false
     {{.}}                  the current list item (for lists of plain text)
     {{> header}}           include src/partials/header.html
     <!--s:name|Label-->    starts a page section the owners can move or remove in the editor */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HHEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Built-in pages (src/<name>.html), landing pages (src/landing.html + a content file) and their content files.
  const PAGES = ['index', 'train', 'memberships', 'visit', 'apply', 'dropin', 'coaching', 'news', 'recovery', 'privacy'];
  const LANDINGS = { 'hyrox-newquay': 'hyrox', 'drop-in-newquay': 'visitors' };
  const CONTENT = ['site', 'home', 'train', 'memberships', 'visit', 'apply', 'dropin', 'coaching', 'news', 'recovery', 'privacy'];
  const FIELD_TYPES = ['text', 'email', 'tel', 'date', 'radio', 'checkboxes', 'select', 'textarea', 'note'];
  // Pages that are built but can be kept off the site until they're ready.
  const HIDEABLE = ['coaching', 'news'];
  // Addresses a new page can't take, because the site already uses them.
  const RESERVED = PAGES.concat(Object.keys(LANDINGS), ['ig', 'join', 'coach', 'signup', 'classes', 'join-online', 'book', 'stats', '_stats', 'start', '404', 'edit', '_edit', 'images', 'sitemap', 'robots', 'site', 'engine',
    'applytojointhehub', 'registerforstart', 'hyperice', 'book-online', 'pricing-plans', 'service-page', 'xmasparty', 'blank', 'blank-1', 'blank-2', 'blank-3', 'copy-of-founders5']);

  // Markers used only while building the editor's version of a page.
  const V0 = '\u0001', V1 = '\u0002', V2 = '\u0003', L0 = '\u0004', L1 = '\u0005', S0 = '\u0006', S1 = '\u0007';

  function escapeHTML(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
      .replace(/\r?\n/g, '<br>');
  }
  const escapeAttr = (v) => escapeHTML(v).replace(/<br>/g, ' ');

  // Pages CMS writes uploaded images as "/images/…". Make them relative so the site works at any address.
  function relativeAssets(v) {
    if (Array.isArray(v)) return v.map(relativeAssets);
    if (v && typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v)) o[k] = relativeAssets(v[k]);
      return o;
    }
    if (typeof v === 'string' && /^\/images\//.test(v)) return v.slice(1);
    return v;
  }

  function getPath(obj, p) {
    if (p == null || p === '') return undefined;
    let v = obj;
    for (const k of String(p).split('.')) { if (v == null || typeof v !== 'object') return undefined; v = v[k]; }
    return v;
  }
  function setPath(obj, p, value) {
    const parts = String(p).split('.');
    let v = obj;
    for (let i = 0; i < parts.length - 1; i++) v = v[parts[i]];
    v[parts[parts.length - 1]] = value;
  }

  function isEmpty(v) {
    return v == null || v === false || v === '' || (Array.isArray(v) && v.length === 0);
  }

  // Each level of the stack is { v: value, p: where it lives in the content files (or null), a: aliases }.
  function lookup(stack, name) {
    if (name === '.') return stack[stack.length - 1];
    const parts = name.split('.');
    for (let i = stack.length - 1; i >= 0; i--) {
      let v = stack[i].v;
      if (v && typeof v === 'object' && parts[0] in v) {
        let p = stack[i].p;
        const alias = stack[i].a && stack[i].a[parts[0]];
        parts.forEach((k, n) => {
          v = v == null ? undefined : v[k];
          if (n === 0 && alias) p = alias;
          else p = p == null ? null : (p ? p + '.' + k : k);
        });
        return { v, p };
      }
    }
    return { v: undefined, p: null };
  }

  const TAG_SOURCE = /\{\{\s*([#^\/>]?)\s*([\w.]+)\s*\}\}/.source;

  // opts: { partial(name) → template text, edit: true to mark editable text, raw: the content as saved, warn(msg) }
  function render(tpl, stack, file, opts) {
    let out = '';
    let pos = 0;
    const TAG = new RegExp(TAG_SOURCE, 'g');
    let m;
    while ((m = TAG.exec(tpl))) {
      out += tpl.slice(pos, m.index);
      const [whole, kind, name] = m;
      pos = m.index + whole.length;
      if (kind === '') {
        const { v, p } = lookup(stack, name);
        if (v === undefined && opts.warn) opts.warn(`${file}: nothing filled in for "${name}"`);
        const text = escapeHTML(v);
        out += opts.edit && editable(opts.raw, p, v) ? V0 + p + V1 + text + V2 : text;
      } else if (kind === '>') {
        out += render(opts.partial(name), stack, name + '.html', opts);
      } else if (kind === '#' || kind === '^') {
        // find the matching close tag, allowing nested sections of the same name
        let depth = 1;
        const inner = new RegExp(`\\{\\{\\s*([#^/])\\s*${name.replace(/\./g, '\\.')}\\s*\\}\\}`, 'g');
        inner.lastIndex = pos;
        let c;
        while ((c = inner.exec(tpl))) {
          if (c[1] === '/') { if (--depth === 0) break; } else depth++;
        }
        if (!c) throw new Error(`${file}: "{{${kind}${name}}}" is never closed`);
        const body = tpl.slice(pos, c.index);
        pos = c.index + c[0].length;
        TAG.lastIndex = pos;
        const { v, p } = lookup(stack, name);
        if (kind === '^') {
          if (isEmpty(v)) out += render(body, stack, file, opts);
        } else if (Array.isArray(v)) {
          const markItems = opts.edit && p != null && Array.isArray(getPath(opts.raw, p));
          v.forEach((item, i) => {
            const obj = item && typeof item === 'object';
            const ctx = obj ? Object.assign({ index: i + 1, odd: i % 2 === 0 }, item) : item;
            const ip = p == null ? null : p + '.' + (obj && item.__i != null ? item.__i : i);
            out += (markItems ? L0 + ip + L1 : '') + render(body, stack.concat([{ v: ctx, p: ip }]), file, opts);
          });
        } else if (!isEmpty(v)) {
          out += render(body, typeof v === 'object' ? stack.concat([{ v, p }]) : stack, file, opts);
        }
      } else if (kind === '/') {
        throw new Error(`${file}: unexpected "{{/${name}}}"`);
      }
    }
    return out + tpl.slice(pos);
  }

  // Text can be edited on the page when it comes straight from a content file (not worked out by the build).
  function editable(raw, p, v) {
    if (p == null || typeof v !== 'string') return false;
    const r = getPath(raw, p);
    return typeof r === 'string' && relativeAssets(r) === v;
  }

  const stripMarks = (s) => s.replace(/\u0001[^\u0002]*\u0002/g, '').replace(/\u0003/g, '')
    .replace(/\u0004[^\u0005]*\u0005/g, '').replace(/\u0006[^\u0007]*\u0007/g, '');
  const RAW_TEXT = { script: 1, style: 1, title: 1, textarea: 1, option: 1, select: 1 };

  // Editor version of a page: editable text becomes <span data-ep="path">, editable links and photos get
  // data-ea="href:path|src:path", list items data-li="path" and page sections data-sec="n".
  function markEditable(html) {
    let out = '', i = 0, inBody = false, li = null, sec = null;
    const n = html.length;
    while (i < n) {
      const c = html[i];
      if (c === '<') {
        if (html.startsWith('<!--', i)) {
          const j = html.indexOf('-->', i), end = j < 0 ? n : j + 3;
          out += stripMarks(html.slice(i, end)); i = end; continue;
        }
        const m = /^<(\/?)([a-zA-Z][\w-]*)/.exec(html.slice(i, i + 40));
        if (m) {
          let j = i + 1, q = null;
          for (; j < n; j++) {
            const ch = html[j];
            if (q) { if (ch === q) q = null; } else if (ch === '"' || ch === "'") q = ch; else if (ch === '>') break;
          }
          let tag = html.slice(i, j + 1);
          const name = m[2].toLowerCase();
          if (m[1]) { out += stripMarks(tag); i = j + 1; continue; }
          if (name === 'body') inBody = true;
          tag = inBody ? markTag(tag, li, sec) : stripMarks(tag); li = null; sec = null;
          out += tag; i = j + 1;
          if (RAW_TEXT[name]) {
            const close = html.toLowerCase().indexOf('</' + name, i), end = close < 0 ? n : close;
            out += stripMarks(html.slice(i, end)); i = end;
          }
          continue;
        }
      }
      if (c === V0) {
        const a = html.indexOf(V1, i), b = html.indexOf(V2, a);
        const p = html.slice(i + 1, a), v = html.slice(a + 1, b);
        out += inBody ? `<span data-ep="${escapeAttr(p)}">${v}</span>` : v;
        i = b + 1; continue;
      }
      if (c === L0) { const b = html.indexOf(L1, i); li = html.slice(i + 1, b); i = b + 1; continue; }
      if (c === S0) { const b = html.indexOf(S1, i); sec = html.slice(i + 1, b); i = b + 1; continue; }
      out += c; i++;
    }
    return out;
  }
  function markTag(tag, li, sec) {
    const ea = [];
    if (tag.indexOf(V0) > -1) {
      tag = tag.replace(/([\w:-]+)="([^"]*)"/g, (all, an, val) => {
        const m = /^\u0001([^\u0002]*)\u0002([^\u0001\u0003]*)\u0003$/.exec(val);
        if (m) ea.push(an + ':' + m[1]);
        return an + '="' + stripMarks(val) + '"';
      });
      tag = stripMarks(tag);
    }
    let extra = '';
    if (ea.length) extra += ` data-ea="${escapeAttr(ea.join('|'))}"`;
    if (li != null) extra += ` data-li="${escapeAttr(li)}"`;
    if (sec != null) extra += ` data-sec="${escapeAttr(sec)}"`;
    return extra ? tag.replace(/\s*\/?>$/, (e) => extra + e) : tag;
  }

  // Form questions are edited as a label, a type and (for choices) options.
  // Give each one a field name from its label and a flag for its type, for the template.
  function prepareFields(fields, file, warn) {
    const used = {};
    return (fields || []).map((f, i) => {
      const type = FIELD_TYPES.includes(f.type) ? f.type : 'text';
      let name = String(f.label || 'question').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'question';
      if (used[name]) name += '_' + (i + 1);
      used[name] = true;
      if ((type === 'radio' || type === 'checkboxes' || type === 'select') && !(f.options || []).length && warn) warn(`${file}: "${f.label}" has no choices`);
      // "Show only when": the question appears only once one of these choices is picked earlier in the form.
      const showWhen = (Array.isArray(f.show_when) ? f.show_when : [f.show_when]).map((v) => String(v || '').trim()).filter(Boolean);
      return Object.assign({ required: false, options: [] }, f, { type, name, id: 'f-' + name, ['is_' + type]: true, show_when_attr: showWhen.join('|') });
    });
  }

  // raw: { site, home, …, settings, layout, pages: { slug: {…} }, hyrox, visitors } exactly as saved.
  // extras: things the build reads from elsewhere ({ timetable_days, instagram_posts }).
  function prepare(raw, extras, warn) {
    extras = extras || {};
    const data = {};
    for (const k of CONTENT) data[k] = relativeAssets(raw[k] || {});
    // Technical settings live in their own file, so editing a page can never wipe them.
    const settings = raw.settings || {};
    Object.assign(data.site, settings.site || {});
    Object.assign(data.train, settings.timetable || {});
    for (const name of Object.values(LANDINGS)) data[name] = relativeAssets(raw[name] || {});
    data.layout = relativeAssets(raw.layout || {});
    data.pages = relativeAssets(raw.pages || {});
    data.train.timetable_days = extras.timetable_days || null;
    data.train.use_own_timetable = !!data.train.timetable_days;
    data.train.use_embed = !data.train.timetable_days;
    data.home.instagram_posts = extras.instagram_posts || [];
    for (const k of ['apply', 'dropin', 'coaching', 'news']) data[k].fields = prepareFields(data[k].fields, k + '.json', warn);
    // Empty sections on the spare page are left out, so a blank page shows nothing half-filled.
    data.news.sections = (data.news.sections || []).map((x, i) => Object.assign({}, x, { __i: i }))
      .filter((x) => String(x.title || '').trim() || (x.paragraphs || []).some((t) => String(t || '').trim()));
    // Athletes and coaches only appear once they have a name, so an empty card never shows.
    for (const name of Object.values(LANDINGS)) {
      const l = data[name];
      l.people = (l.people || []).map((x, i) => Object.assign({}, x, { __i: i })).filter((x) => String(x.name || '').trim())
        .map((x) => Object.assign({}, x, { achievements: (x.achievements || []).filter((a) => String(a || '').trim()), instagram: String(x.instagram || '').replace(/^@/, '').trim() }));
      l.faqs = (l.faqs || []).map((f, i) => Object.assign({}, f, { __i: i })).filter((f) => f.question && f.answer);
    }
    return data;
  }

  // Every page on the site, in menu order, with its file name and a friendly name for the editor.
  const NAMES = { index: 'Home', train: 'Train', memberships: 'Memberships', visit: 'Visit', recovery: 'Recovery', coaching: 'Online coaching',
    apply: 'Apply to join', dropin: 'Drop-in', news: 'Spare page (News)', privacy: 'Privacy notice', 'hyrox-newquay': 'HYROX training page', 'drop-in-newquay': 'Visiting Newquay page' };
  function pageList(data) {
    const list = PAGES.concat(Object.keys(LANDINGS)).map((id) => ({ id, file: id + '.html', name: NAMES[id] || id, kind: PAGES.includes(id) ? 'page' : 'landing' }));
    for (const slug of Object.keys(data.pages || {}).sort()) {
      list.push({ id: 'p:' + slug, file: slug + '.html', name: (data.pages[slug] || {}).title || slug, kind: 'custom', slug });
    }
    return list;
  }

  function isLive(data, id) {
    if (id.startsWith('p:')) return true;
    return !HIDEABLE.includes(id) || !!data[id].live;
  }

  // Business details for Google (schema.org), so search and Maps can tie the site to the Google Business Profile.
  function businessSchema(data, base) {
    const site = data.site;
    const details = (data.visit && data.visit.details) || [];
    const find = (re) => (details.find((d) => re.test(d.label || '')) || {}).value || '';
    const address = String(find(/address/i)).split(/,|\n/).map((x) => x.trim()).filter(Boolean);
    const hours = String(find(/hours/i));
    const schema = {
      '@context': 'https://schema.org',
      '@type': 'ExerciseGym',
      name: site.title,
      description: site.description,
      url: base + '/',
      image: base + '/' + String(data.home.hero.image || '').replace(/^\//, ''),
      address: Object.assign({ '@type': 'PostalAddress', addressCountry: 'GB' },
        address[0] ? { streetAddress: address[0] } : {},
        address[1] ? { addressLocality: address[1] } : {},
        address[2] ? { addressRegion: address[2] } : {},
        site.postcode ? { postalCode: site.postcode } : {}),
      sameAs: [site.instagram && `https://www.instagram.com/${site.instagram}/`, site.google_profile_url].filter(Boolean),
    };
    if (site.google_profile_url) schema.hasMap = site.google_profile_url;
    if (/24\s*hours/i.test(hours)) {
      schema.openingHoursSpecification = [{ '@type': 'OpeningHoursSpecification',
        dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], opens: '00:00', closes: '23:59' }];
    }
    return '<script type="application/ld+json">' + JSON.stringify(schema).replace(/</g, '\\u003c') + '</script>';
  }

  // Tells Google the site's name (shown above the result and with sitelinks). Home page only, as Google asks.
  function websiteSchema(data, base) {
    const name = data.site.title;
    const short = String(name).replace(/\s+Newquay$/i, '');
    const schema = { '@context': 'https://schema.org', '@type': 'WebSite', name, url: base + '/' };
    if (short && short !== name) schema.alternateName = short;
    return '<script type="application/ld+json">' + JSON.stringify(schema).replace(/</g, '\\u003c') + '</script>';
  }

  function faqSchema(faqs) {
    return faqs.length ? '<script type="application/ld+json">' + JSON.stringify({
      '@context': 'https://schema.org', '@type': 'FAQPage',
      mainEntity: faqs.map((f) => ({ '@type': 'Question', name: f.question, acceptedAnswer: { '@type': 'Answer', text: f.answer } })),
    }).replace(/</g, '\\u003c') + '</script>' : '';
  }

  // Pages added in the editor that show in the top menu and the footer.
  function menuPages(data, current) {
    return Object.keys(data.pages || {}).sort().filter((s) => data.pages[s].show_in_menu)
      .map((s) => ({ file: s + '.html', title: data.pages[s].menu_label || data.pages[s].title || s, current: current === 'p:' + s }));
  }

  // Blocks the owners can add to any page (src/blocks/<type>.html). Some need a little preparing first.
  function prepareBlock(block, i, warn) {
    const b = Object.assign({}, block);
    if (b.type === 'form') b.fields = prepareFields(b.fields, 'form block', warn);
    if (b.type === 'faq') b.faqs = (b.faqs || []).map((f, n) => Object.assign({}, f, { __i: n })).filter((f) => f.question || f.answer);
    b.block_number = i + 1;
    b.is_first = i === 0;
    return b;
  }

  // Put a page's sections in the owners' chosen order, with any added blocks.
  // T: { templates, partials, blocks, blockInfo }
  function arrange(html, layout, layoutPath, stack, T, opts) {
    const a = html.indexOf('<main>'), b = html.lastIndexOf('</main>');
    if (a < 0 || b < 0) return { html, builtins: [] };
    const parts = html.slice(a + 6, b).split(/<!--s:([\w-]+)\|([^>]*?)-->\n?/);
    const chunks = {}, builtins = [];
    for (let k = 1; k < parts.length; k += 3) { chunks[parts[k]] = parts[k + 2]; builtins.push({ name: parts[k], label: parts[k + 1] }); }
    if (!builtins.length && !Array.isArray(layout)) return { html, builtins };
    const order = Array.isArray(layout) ? layout : builtins.map((x) => '@' + x.name);
    let mid = '';
    order.forEach((item, i) => {
      let chunk = '';
      if (typeof item === 'string') {
        chunk = chunks[item.replace(/^@/, '')] || '';
      } else if (item && T.blocks[item.type]) {
        const bp = layoutPath == null ? null : layoutPath + '.' + i;
        chunk = '\n' + render(T.blocks[item.type], stack.concat([{ v: prepareBlock(item, i, opts.warn), p: bp }]), 'blocks/' + item.type + '.html', opts) + '\n';
      }
      if (opts.edit && stripMarks(chunk).trim()) chunk = chunk.replace(/^(\s*)/, '$1' + S0 + i + S1);
      mid += chunk;
    });
    return { html: html.slice(0, a + 6) + parts[0] + mid + html.slice(b), builtins };
  }

  // Build one page. Returns { file, html, builtins (the page's own sections), layoutPath }.
  // opts: { edit, raw, warn }
  function renderPage(T, data, id, opts) {
    opts = Object.assign({ partial: (n) => T.partials[n] }, opts || {});
    const raw = opts.raw;
    const site = data.site;
    const base = String(site.site_url || '').replace(/\/+$/, '');
    const common = { menu_pages: menuPages(data, id) };
    let tpl, ctx, file, schema = '', aliases = null, layout, layoutPath;
    if (id.startsWith('p:')) {
      const slug = id.slice(2), p = data.pages[slug];
      if (!p) throw new Error('No page called ' + slug);
      file = slug + '.html';
      tpl = T.templates.page;
      aliases = { custom: 'pages.' + slug };
      const firstImage = (p.sections || []).map((s) => s && s.image).filter(Boolean)[0];
      ctx = Object.assign({}, data, common, {
        custom: p, page: id,
        page_hidden: !!p.hidden,
        page_url: base + '/' + file,
        page_description: p.seo_description || site.description,
        page_title: `${p.title || slug} · ${site.title}`,
        og_image: base + '/' + String(firstImage || data.home.hero.image || '').replace(/^\//, ''),
      });
      layout = p.sections || [];
      layoutPath = 'pages.' + slug + '.sections';
    } else if (LANDINGS[id]) {
      const name = LANDINGS[id], l = data[name];
      file = id + '.html';
      tpl = T.templates.landing;
      aliases = { landing: name };
      ctx = Object.assign({}, data, common, {
        landing: l, page: id,
        page_url: base + '/' + file,
        page_description: l.seo_description || site.description,
        page_title: `${l.seo_title || l.title} · ${site.title}`,
        og_image: base + '/' + String(l.image || data.home.hero.image || '').replace(/^\//, ''),
      });
      // Questions also go to Google as an FAQ, so they can show under the page in search results.
      schema = (base ? businessSchema(data, base) : '') + faqSchema(l.faqs);
      layout = data.layout[id];
      layoutPath = 'layout.' + id;
    } else if (PAGES.includes(id)) {
      file = id + '.html';
      tpl = T.templates[id];
      ctx = Object.assign({}, data, common, {
        page: id, ['is_' + id]: true,
        // A page that isn't live yet (e.g. Online coaching) is built but kept out of Google until it is.
        page_hidden: HIDEABLE.includes(id) && !data[id].live,
        page_url: base + (id === 'index' ? '/' : '/' + file),
        // Each page can have its own Google description; otherwise the one in Site settings is used.
        page_description: (data[id === 'index' ? 'home' : id] || {}).seo_description || site.description,
        page_title: id === 'index' ? site.title : `${data[id].title} · ${site.title}`,
        og_image: base + '/' + String(data.home.hero.image || '').replace(/^\//, ''),
      });
      schema = (base && id === 'index' ? websiteSchema(data, base) : '') + (base && (id === 'index' || id === 'visit') ? businessSchema(data, base) : '');
      layout = data.layout[id];
      layoutPath = 'layout.' + id;
    } else {
      throw new Error('Unknown page ' + id);
    }
    if (opts.edit) ctx.editing = true;
    const stack = [{ v: ctx, p: '', a: aliases }];
    let html = render(tpl, stack, file, opts);
    const arranged = arrange(html, layout, raw && Array.isArray(getPath(raw, layoutPath)) ? layoutPath : (opts.edit ? layoutPath : null), stack, T, opts);
    html = arranged.html.replace('<!--business-schema-->', schema);
    html = opts.edit ? markEditable(html) : stripMarks(html).replace(/<!--s:[\w-]+\|[^>]*?-->\n?/g, '');
    return { file, html, builtins: arranged.builtins, layoutPath, layout: Array.isArray(layout) ? layout : null };
  }

  return { PAGES, LANDINGS, CONTENT, RESERVED, NAMES, escapeHTML, relativeAssets, getPath, setPath, render, prepare, prepareFields, renderPage, pageList, isLive, markEditable };
});
