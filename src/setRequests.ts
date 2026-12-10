import { body, json, assert, type Env } from './types';

const PLANS = ['set', 'speaker', 'undecided'];
const SETS = ['1', '2-5', '6+'];
const USE_CASES = ['family', 'streamer', 'school', 'event', 'other'];
const LOCAL = /^[^\s@.]+(\.[^\s@.]+)*$/;
const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i;
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SetRequest {
  email: string;
  plan: string;
  sets: string;
  useCase: string;
  message: string;
}

function validEmail(email: string) {
  if (email.length > 254) return false;
  const at = email.indexOf('@');
  if (at < 1 || at !== email.lastIndexOf('@')) return false;
  const local = email.slice(0, at);
  const labels = email.slice(at + 1).split('.');
  return (
    local.length <= 64 &&
    LOCAL.test(local) &&
    labels.length >= 2 &&
    labels.every((l) => l.length <= 63 && LABEL.test(l))
  );
}

export function validateSetRequest(b: any): SetRequest {
  assert(b && typeof b === 'object', 'リクエストが不正です');
  assert(typeof b.email === 'string', 'メールアドレスを入力してください');
  const email = b.email.trim().toLowerCase();
  assert(validEmail(email), 'メールアドレスの形式が正しくありません');
  assert(PLANS.includes(b.plan), '気になるセットを選んでください');
  assert(SETS.includes(b.sets), '希望する部数を選んでください');
  assert(USE_CASES.includes(b.useCase), '使う場面を選んでください');
  assert(
    b.message === undefined || b.message === null || typeof b.message === 'string',
    'ひと言が不正です',
  );
  const message = typeof b.message === 'string' ? b.message.trim() : '';
  assert(message.length <= 500, 'ひと言は500文字までです');
  assert(b.consent === true, '「お預かりする情報」への同意が必要です');
  return { email, plan: b.plan, sets: b.sets, useCase: b.useCase, message };
}

// Keyed with RATE_SALT when set (HMAC-SHA-256); plain SHA-256 otherwise.
async function hashHex(text: string, salt?: string) {
  const data = new TextEncoder().encode(text);
  let digest: ArrayBuffer;
  if (salt) {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(salt),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    digest = await crypto.subtle.sign('HMAC', key, data);
  } else digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export async function cleanupHits(db: D1Database, now = Date.now()) {
  await db
    .prepare('DELETE FROM set_request_hits WHERE at < ?')
    .bind(now - DAY_MS)
    .run();
}

async function recordHit(req: Request, env: Env, now: number) {
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  const key = await hashHex(ip + ':' + new Date(now).toISOString().slice(0, 10), env.RATE_SALT);
  await cleanupHits(env.DB, now);
  // Insert first, then count including this hit, so concurrent requests cannot slip past the limit.
  await env.DB.prepare('INSERT INTO set_request_hits (key, at) VALUES (?, ?)').bind(key, now).run();
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM set_request_hits WHERE key = ? AND at >= ?',
  )
    .bind(key, now - RATE_WINDOW_MS)
    .first<{ n: number }>();
  return (row?.n ?? 0) <= RATE_LIMIT;
}

export async function setRequests(req: Request, env: Env): Promise<Response> {
  assert(req.method === 'POST', 'Method not allowed', 405);
  assert(req.headers.get('Origin') === new URL(req.url).origin, 'Forbidden', 403);
  const now = Date.now();
  const b = await body(req, 4_000, '送信内容が大きすぎます');
  assert(b && typeof b === 'object', 'リクエストが不正です');
  const honeypot = typeof b.hp_field === 'string' && b.hp_field.length > 0;
  // Invalid requests (typos) are rejected without counting toward the rate limit.
  const r = honeypot ? null : validateSetRequest(b);
  if (!(await recordHit(req, env, now))) {
    const res = json({ error: '短い時間に送信が続いたため受け付けを止めています。' }, 429);
    res.headers.set('Retry-After', '600');
    return res;
  }
  if (!r) return json({ ok: true }, 201);
  await env.DB.prepare(
    `INSERT INTO set_requests (id, email, plan, sets, use_case, message, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO NOTHING`,
  )
    .bind(crypto.randomUUID(), r.email, r.plan, r.sets, r.useCase, r.message || null, now, now)
    .run();
  return json({ ok: true }, 201);
}
