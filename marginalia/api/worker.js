// Marginalia accounts API: a Cloudflare Worker on the free plan, with a D1 database bound as DB.
// Profiles are anonymous: a unique username and a password, nothing else. Each profile keeps
// one library (the app's saved state as JSON) so it can be opened in any browser. No email,
// name or IP address is stored. It also has a small reader (/fetch) so the app can load
// podcast feeds, transcripts and articles that browsers can't fetch from other sites.
const ORIGINS = ['https://1006udm.github.io', 'http://localhost:8765'];
const SESSION_DAYS = 90;
const MAX_LIBRARY = 1_800_000;   // characters; D1 rows top out at 2 MB
const ITERATIONS = 10_000;        // the browser already stretched the password 150,000 times
const USER_RE = /^[a-z0-9_.]{3,24}$/;
const RESERVED = new Set(['admin', 'root', 'support', 'marginalia', 'help', 'api', 'system']);
const te = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', te.encode(s)));
async function stretch(secret, saltB64) {
  const key = await crypto.subtle.importKey('raw', te.encode(secret), 'PBKDF2', false, ['deriveBits']);
  const salt = Uint8Array.from(atob(saltB64), c => c.charCodeAt(0));
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS }, key, 256));
}
function same(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
async function newSession(env, username) {
  const token = b64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' }[c]));
  await env.DB.prepare('INSERT INTO sessions(token_hash, username, expires) VALUES (?, ?, ?)')
    .bind(await sha256(token), username, Date.now() + SESSION_DAYS * 864e5).run();
  await env.DB.prepare('DELETE FROM sessions WHERE expires < ?').bind(Date.now()).run();
  return token;
}
async function whoIs(env, token) {
  const row = await env.DB.prepare('SELECT username, expires FROM sessions WHERE token_hash = ?').bind(await sha256(token)).first();
  return row && row.expires > Date.now() ? row.username : null;
}
async function readJSON(req) { try { return await req.json(); } catch (e) { return {}; } }

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Base, X-Force',
      'Access-Control-Max-Age': '86400', 'Vary': 'Origin',
    };
    const json = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body),
      { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (origin && !ORIGINS.includes(origin)) return json({ error: 'origin' }, 403);
    const url = new URL(req.url), path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/' || path === '/health') return json({ ok: true, service: 'marginalia' });

      if (req.method === 'GET' && path === '/available') {
        const u = (url.searchParams.get('u') || '').trim().toLowerCase();
        if (!USER_RE.test(u) || RESERVED.has(u)) return json({ available: false, reason: 'invalid' });
        const row = await env.DB.prepare('SELECT 1 FROM users WHERE username = ?').bind(u).first();
        return json({ available: !row });
      }

      if (req.method === 'POST' && path === '/signup') {
        const b = await readJSON(req);
        const u = String(b.username || '').trim().toLowerCase();
        const pw = String(b.pw || '');
        if (!USER_RE.test(u) || RESERVED.has(u)) return json({ error: 'username_invalid' }, 400);
        if (pw.length < 40) return json({ error: 'pw_invalid' }, 400);
        const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
        try {
          await env.DB.prepare('INSERT INTO users(username, salt, hash, created) VALUES (?, ?, ?, ?)')
            .bind(u, salt, await stretch(pw, salt), Date.now()).run();
        } catch (e) {
          if (/UNIQUE|constraint/i.test(String(e && e.message))) return json({ error: 'username_taken' }, 409);
          throw e;
        }
        return json({ username: u, token: await newSession(env, u) });
      }

      if (req.method === 'POST' && path === '/login') {
        const b = await readJSON(req);
        const u = String(b.username || '').trim().toLowerCase(), pw = String(b.pw || '');
        const row = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(u).first();
        if (!row) return json({ error: 'bad_login' }, 401);
        if (row.locked_until > Date.now()) return json({ error: 'locked', until: row.locked_until }, 429);
        if (!same(await stretch(pw, row.salt), row.hash)) {
          const fails = row.failed + 1, lock = fails >= 8;
          await env.DB.prepare('UPDATE users SET failed = ?, locked_until = ? WHERE username = ?')
            .bind(lock ? 0 : fails, lock ? Date.now() + 15 * 60e3 : 0, u).run();
          return json({ error: lock ? 'locked' : 'bad_login' }, lock ? 429 : 401);
        }
        if (row.failed) await env.DB.prepare('UPDATE users SET failed = 0 WHERE username = ?').bind(u).run();
        return json({ username: row.username, token: await newSession(env, row.username) });
      }

      // Reader: loads a public page, podcast feed or transcript for the app, which browsers
      // can't fetch from other sites themselves. Text only, browsers on the portfolio only.
      if (req.method === 'GET' && path === '/fetch') {
        if (!origin) return json({ error: 'origin' }, 403);
        let target; try { target = new URL(url.searchParams.get('url') || ''); } catch (e) { return json({ error: 'bad_url' }, 400); }
        const host = target.hostname.toLowerCase();
        if (!/^https?:$/.test(target.protocol) || target.username || /^(localhost|0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('workers.dev') || host.includes(':'))
          return json({ error: 'bad_url' }, 400);
        const r = await fetch(target.toString(), { redirect: 'follow', headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; MarginaliaReader/1.0; +https://1006udm.github.io/Portfolio/marginalia/)',
          'Accept': 'text/html,application/xhtml+xml,application/rss+xml,application/xml;q=0.9,text/xml,text/vtt,application/x-subrip,application/json,text/plain;q=0.8,*/*;q=0.3' },
          cf: { cacheTtl: 1800, cacheEverything: true } });
        const type = (r.headers.get('Content-Type') || '').toLowerCase();
        if (type && !/(text\/|xml|json|subrip|vtt)/.test(type)) return json({ error: 'type' }, 415);
        if (Number(r.headers.get('Content-Length') || 0) > 8e6) return json({ error: 'too_big' }, 413);
        return new Response(r.body, { status: r.ok ? 200 : 502, headers: { ...cors, 'Content-Type': type || 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=1800', 'X-Final-Url': r.url, 'Access-Control-Expose-Headers': 'X-Final-Url' } });
      }

      const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      const me = token ? await whoIs(env, token) : null;
      if (!me) return json({ error: 'signed_out' }, 401);

      if (req.method === 'GET' && path === '/me') {
        const row = await env.DB.prepare('SELECT username, created FROM users WHERE username = ?').bind(me).first();
        return json(row || { error: 'signed_out' }, row ? 200 : 401);
      }
      if (req.method === 'GET' && path === '/library') {
        const row = await env.DB.prepare('SELECT data, updated FROM libraries WHERE username = ?').bind(me).first();
        return json(row ? `{"updated":${row.updated},"data":${row.data}}` : '{"updated":0,"data":null}');
      }
      if (req.method === 'PUT' && path === '/library') {
        const text = await req.text();
        if (text.length > MAX_LIBRARY) return json({ error: 'too_big' }, 413);
        if (text[0] !== '{') return json({ error: 'bad_data' }, 400);
        const base = Number(req.headers.get('X-Base') || 0), force = req.headers.get('X-Force') === '1';
        const cur = await env.DB.prepare('SELECT updated FROM libraries WHERE username = ?').bind(me).first();
        if (cur && !force && base !== cur.updated) return json({ error: 'conflict', updated: cur.updated }, 409);
        const updated = Math.max(Date.now(), (cur ? cur.updated : 0) + 1);
        await env.DB.prepare('INSERT INTO libraries(username, data, updated) VALUES (?, ?, ?) ON CONFLICT(username) DO UPDATE SET data = excluded.data, updated = excluded.updated')
          .bind(me, text, updated).run();
        return json({ updated });
      }
      if (req.method === 'POST' && path === '/logout') {
        await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
        return json({ ok: true });
      }
      if (req.method === 'POST' && path === '/delete') {
        const b = await readJSON(req);
        const row = await env.DB.prepare('SELECT salt, hash FROM users WHERE username = ?').bind(me).first();
        if (!row || !same(await stretch(String(b.pw || ''), row.salt), row.hash)) return json({ error: 'bad_login' }, 401);
        await env.DB.batch([
          env.DB.prepare('DELETE FROM libraries WHERE username = ?').bind(me),
          env.DB.prepare('DELETE FROM sessions WHERE username = ?').bind(me),
          env.DB.prepare('DELETE FROM users WHERE username = ?').bind(me),
        ]);
        return json({ ok: true });
      }
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      return json({ error: 'server' }, 500);
    }
  },
};
