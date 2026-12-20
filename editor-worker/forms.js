/* Form sends for the stats dashboard.

   When someone sends a form on the website (Apply to join, drop-in, online coaching, spare page), the site also
   sends a small note here: which form, the membership they picked, their "How did you hear about us?" answer, and
   how they reached the website. No name, email, phone number or message is ever sent or kept.

   POST /api/form-sent is the one address on this Worker that is open without the owners' login (a Cloudflare
   Access "Bypass" rule for that path), because website visitors send it. It only accepts notes from the
   website itself, keeps every value short, and stores them in the D1 database bound as STATS_DB. */

const FORMS = { '/apply': 'Apply to join', '/dropin': 'Drop-in', '/drop-in-newquay': 'Drop-in (visitors page)', '/coaching': 'Online coaching', '/news': 'Spare page' };
const DEVICE = (ua) => (/iPad|Tablet/i.test(ua) ? 'tablet' : /Mobi|iPhone|Android/i.test(ua) ? 'mobile' : 'desktop');
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export function formName(path) {
  const p = clean(path, 80).replace(/\/index\.html$/, '/').replace(/\.html$/, '').replace(/(.)\/$/, '$1');
  return FORMS[p] || null;
}

function allowedOrigin(origin, env) {
  if (!origin) return false;
  const site = env.SITE_ORIGIN.replace(/\/+$/, '');
  const www = site.replace('://', '://www.');
  return origin === site || origin === www || (env.DEV_ORIGIN && origin === env.DEV_ORIGIN);
}

export async function logFormSend(request, env) {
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

// The form sends between two dates (inclusive), for the dashboard.
export async function formStats(env, from, to) {
  if (!env.STATS_DB) return { ready: false };
  const end = new Date(Date.parse(to + 'T00:00:00Z') + 864e5).toISOString();
  const { results } = await env.STATS_DB.prepare('SELECT at, form, choice, heard, source, device FROM form_sends WHERE at >= ? AND at < ? ORDER BY at DESC LIMIT 2000')
    .bind(from + 'T00:00:00.000Z', end).all();
  const count = (key) => {
    const m = new Map();
    for (const r of results) { const k = r[key] || 'Not given'; m.set(k, (m.get(k) || 0) + 1); }
    return [...m.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
  };
  return {
    ready: true, total: results.length,
    byForm: count('form'), byHeard: count('heard'), bySource: count('source'), byChoice: count('choice'),
    recent: results.slice(0, 50),
  };
}
