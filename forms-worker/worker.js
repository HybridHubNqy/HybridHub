/* Hybrid Hub form counter: a tiny Cloudflare Worker (free plan), separate from the editor so it needs no login.

   When someone sends a form on the website (Apply to join, drop-in, online coaching, spare page), the site also
   sends a small note here: which form, the membership they picked, their "How did you hear about us?" answer, and
   how they reached the website. No name, email, phone number or message is ever sent or kept.

   It only accepts notes from the website's own pages, keeps every value short, and stores them in the D1 database
   hybridhub-stats (binding STATS_DB), which the owners' stats page (editor-worker, /stats) reads.
   Deploy: npx wrangler deploy (in this folder). */

const FORMS = { '/apply': 'Apply to join', '/dropin': 'Drop-in', '/drop-in-newquay': 'Drop-in (visitors page)', '/coaching': 'Online coaching', '/news': 'Spare page' };
const DEVICE = (ua) => (/iPad|Tablet/i.test(ua) ? 'tablet' : /Mobi|iPhone|Android/i.test(ua) ? 'mobile' : 'desktop');
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

function formName(path) {
  const p = clean(path, 80).replace(/\/index\.html$/, '/').replace(/\.html$/, '').replace(/(.)\/$/, '$1');
  if (FORMS[p]) return FORMS[p];
  // Pages the owners make in the on-page editor (such as /7-day-trial) are named from their address.
  if (/^\/[a-z0-9][a-z0-9-]{0,39}$/.test(p)) { const n = p.slice(1).replace(/-/g, ' '); return n.charAt(0).toUpperCase() + n.slice(1); }
  return null;
}

function allowedOrigin(origin, env) {
  if (!origin) return false;
  const site = env.SITE_ORIGIN.replace(/\/+$/, '');
  const www = site.replace('://', '://www.');
  return origin === site || origin === www || (env.DEV_ORIGIN && origin === env.DEV_ORIGIN);
}

async function logFormSend(request, env) {
  const origin = request.headers.get('Origin');
  const cors = allowedOrigin(origin, env) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: Object.assign({ 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' }, cors) });
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  if (!cors['Access-Control-Allow-Origin']) return new Response(null, { status: 403 });
  if (!env.STATS_DB) return new Response(null, { status: 503, headers: cors });
  const text = await request.text();
  if (text.length > 2000) return new Response(null, { status: 413, headers: cors });
  let b;
  try { b = JSON.parse(text); } catch (e) { return new Response(null, { status: 400, headers: cors }); }
  const form = formName(b.form);
  if (!form) return new Response(null, { status: 400, headers: cors });
  const country = clean(request.headers.get('CF-IPCountry'), 2).toUpperCase();
  await env.STATS_DB.prepare('INSERT INTO form_sends (at, form, choice, heard, source, device, country) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(new Date().toISOString(), form, clean(b.choice, 80) || null, clean(b.heard, 80) || null, clean(b.source, 120) || null,
      DEVICE(request.headers.get('User-Agent') || ''), /^[A-Z]{2}$/.test(country) ? country : null)
    .run();
  return new Response(null, { status: 204, headers: cors });
}


export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/form-sent') return new Response('Not found', { status: 404 });
    try { return await logFormSend(request, env); } catch (e) { console.error(e && e.stack || e); return new Response(null, { status: 500 }); }
  },
};
