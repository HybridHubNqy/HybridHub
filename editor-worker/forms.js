/* Form sends for the stats dashboard (/stats). The website sends a note for each form to the separate
   forms-worker (no login needed there); it stores them in the D1 database bound here as STATS_DB. */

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
