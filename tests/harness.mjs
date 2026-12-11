import { randomUUID } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { generateKeyPair, exportSPKI, SignJWT } from 'jose';
import { readFile } from 'node:fs/promises';
// Emulation of Workers Static Assets' public/_headers: rules in file order, `*` splats and
// `:name` placeholders, values joined with ", " when set twice, and `! Name` to detach.
export function parseHeaders(text) {
  const rules = [];
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      const source = line
        .trim()
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/:[a-z]\w*/gi, '[^/]+');
      rules.push({ match: new RegExp('^' + source + '$'), ops: [] });
    } else if (line.trim().startsWith('! ')) rules.at(-1).ops.push([line.trim().slice(2), null]);
    else {
      const i = line.indexOf(':');
      rules.at(-1).ops.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
    }
  }
  /** Header ops for a path, merged: [[name, value]]; value null means "delete" (detached). */
  return (path) => {
    const out = new Map();
    for (const rule of rules.filter((r) => r.match.test(path)))
      for (const [name, value] of rule.ops) {
        const key = name.toLowerCase();
        if (value === null) out.set(key, [name, null]);
        else out.set(key, [name, out.get(key)?.[1] ? out.get(key)[1] + ', ' + value : value]);
      }
    return [...out.values()];
  };
}
export async function setup({ engine = false, joinLimit } = {}) {
  const staticHeaders = parseHeaders(await readFile('public/_headers', 'utf8'));
  const scriptPath = `.cache/test-worker-${randomUUID()}.mjs`;
  const engineRequests = [];
  const audit = JSON.parse(await readFile('docs/voicevox-audit.json', 'utf8'));
  const fixtureWav = Buffer.alloc(100);
  fixtureWav.write('RIFF');
  fixtureWav.write('WAVE', 8);
  await build({
    entryPoints: ['tests/fixture-worker.js'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    external: ['cloudflare:workers'],
    outfile: scriptPath,
  });
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const publicPem = await exportSPKI(publicKey);
  const domain = 'clerk.karta.test';
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'karuta-test',
      modules: true,
      scriptPath,
      compatibilityDate: '2026-11-01',
      r2Buckets: ['MEDIA'],
      d1Databases: ['DB'],
      durableObjects: { ROOMS: { className: 'KarutaRoom', useSQLite: true } },
      bindings: {
        CLERK_PUBLISHABLE_KEY: 'pk_test_' + Buffer.from(domain + '$').toString('base64'),
        CLERK_JWT_KEY: publicPem,
        CLERK_AUTHORIZED_PARTIES: 'https://karta.test',
        // Browser tests join many times from one address; integration keeps the real limit.
        ...(joinLimit ? { TEST_JOIN_LIMIT: String(joinLimit) } : {}),
        ...(engine
          ? {
              VOICEVOX_ENGINE_URL: 'https://engine.karta.test',
              VOICEVOX_API_KEY: 'test-fixture-key',
            }
          : {}),
      },
      ...(engine
        ? {
            outboundService: async (req) => {
              const url = new URL(req.url);
              engineRequests.push({ path: url.pathname, auth: req.headers.get('Authorization') });
              if (url.pathname === '/speakers')
                return Response.json(
                  audit.characters
                    .filter((x) => x.allowed)
                    .map((x, i) => ({ speaker_uuid: x.uuid, styles: [{ id: i + 1 }] })),
                );
              if (url.pathname === '/audio_query')
                return url.searchParams.get('text') === 'redirect'
                  ? new Response(null, {
                      status: 302,
                      headers: { Location: 'https://elsewhere.test' },
                    })
                  : Response.json({ accent_phrases: [], speedScale: 1 });
              if (url.pathname === '/synthesis')
                return new Response(fixtureWav, { headers: { 'Content-Type': 'audio/wav' } });
              return new Response('no', { status: 404 });
            },
          }
        : {}),
      serviceBindings: {
        ASSETS: async (req) => {
          const res = await serveAsset(req);
          for (const [k, v] of staticHeaders(new URL(req.url).pathname))
            if (v === null) res.headers.delete(k);
            else res.headers.set(k, v);
          return res;
        },
      },
    }),
  );
  async function serveAsset(req) {
    try {
      const path = new URL(req.url).pathname;
      const file = path.endsWith('/') ? path.slice(1) + 'index.html' : path.slice(1);
      if (file.includes('..') || file === '_headers') throw new Error('not an asset');
      const b = await readFile('public/' + file);
      const ext = file.split('.').pop();
      return new Response(b, {
        headers: {
          'Content-Type':
            {
              html: 'text/html',
              js: 'text/javascript',
              mjs: 'text/javascript',
              css: 'text/css',
              wasm: 'application/wasm',
              json: 'application/json',
              xml: 'application/xml',
              txt: 'text/plain',
              svg: 'image/svg+xml',
              png: 'image/png',
            }[ext] || 'application/octet-stream',
        },
      });
    } catch {
      if (new URL(req.url).pathname.startsWith('/api/'))
        return new Response('not found', { status: 404 });
      return new Response(await readFile('public/404.html'), {
        status: 404,
        headers: { 'Content-Type': 'text/html' },
      });
    }
  }
  await mf.ready;
  const db = await mf.getD1Database('DB');
  for (const migration of [
    '0001_decks.sql',
    '0002_set_requests.sql',
    '0003_set_request_hits.sql',
  ]) {
    const sql = await readFile('migrations/' + migration, 'utf8');
    await db.batch(
      sql
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => db.prepare(s)),
    );
  }
  const tokens = {};
  for (const id of ['user_host', 'user_other', 'user_limit'])
    tokens[id] = await new SignJWT({ sid: 'sess_test', azp: 'https://karta.test', sts: 'active' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })
      .setIssuer('https://' + domain)
      .setSubject(id)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  let ipSeq = 0;
  const api = async (
    path,
    { method = 'GET', user = 'user_host', data, raw, headers = {} } = {},
  ) => {
    if (user) headers.Authorization = 'Bearer ' + tokens[user];
    // A distinct client address per request unless a test sets one (per-IP limits are tested
    // explicitly with fixed addresses).
    headers['CF-Connecting-IP'] ??= `192.0.2.${(ipSeq = (ipSeq % 250) + 1)}`;
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    return mf.dispatchFetch('https://karta.test' + path, {
      method,
      headers,
      body: raw ?? (data === undefined ? undefined : JSON.stringify(data)),
    });
  };
  return { mf, db, tokens, api, engineRequests };
}
