import { HttpError, type Env } from './types';

/** Sliding-window limits, stored as hashed keys in set_request_hits (cleaned daily by cron). */
export const LIMITS = {
  rooms: { max: 20, windowMs: 10 * 60_000, message: '対戦の作成が多すぎます' },
  // A full 46-card deck with audio is 92 uploads, plus media from a backup import.
  upload: { max: 200, windowMs: 10 * 60_000, message: 'アップロードが多すぎます' },
  voicevox: { max: 120, windowMs: 10 * 60_000, message: '音声の生成が多すぎます' },
  join: { max: 20, windowMs: 60_000, message: '参加の操作が多すぎます' },
} as const;

/**
 * Records one hit for `id` (a user id, or a client IP) unless the window is already full, then
 * throws 429 with Retry-After. Rejected requests write nothing (no D1 write amplification).
 * The raw id is never stored, only an HMAC of scope and id.
 */
export async function rateLimit(env: Env, scope: keyof typeof LIMITS, id: string) {
  const { windowMs, message } = LIMITS[scope];
  // TEST_JOIN_LIMIT is only bound by the browser test harness (many joins from one address);
  // it is an environment binding, never something a request can set.
  const max =
    scope === 'join' && Number(env.TEST_JOIN_LIMIT) > 0
      ? Number(env.TEST_JOIN_LIMIT)
      : LIMITS[scope].max;
  const now = Date.now();
  const key = await hashHex(`${scope}:${id}`, env.RATE_SALT);
  if (await insertIfUnder(env.DB, key, now, windowMs, max)) return;
  // Full: a slot opens when the oldest hit in the window leaves it.
  const row = await env.DB.prepare(
    'SELECT MIN(at) AS first FROM set_request_hits WHERE key = ? AND at >= ?',
  )
    .bind(key, now - windowMs)
    .first<{ first: number | null }>();
  const wait = Math.max(1, Math.ceil(((row?.first ?? now) + windowMs - now) / 1000));
  throw new HttpError(
    429,
    `${message}。${wait >= 60 ? `${Math.ceil(wait / 60)}分` : `${wait}秒`}ほど待ってからもう一度お試しください`,
    { 'Retry-After': String(wait) },
  );
}

/**
 * One conditional INSERT: the count and the write happen in the same SQLite statement, so
 * concurrent requests cannot both take the last slot. Returns whether the hit was recorded.
 */
export async function insertIfUnder(
  db: D1Database,
  key: string,
  now: number,
  windowMs: number,
  max: number,
) {
  const result = await db
    .prepare(
      `INSERT INTO set_request_hits (key, at)
       SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM set_request_hits WHERE key = ?1 AND at >= ?3) < ?4`,
    )
    .bind(key, now, now - windowMs, max)
    .run();
  return result.meta.changes === 1;
}

export async function hashHex(text: string, salt?: string) {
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

export function clientIp(req: Request) {
  return req.headers.get('CF-Connecting-IP') || 'unknown';
}
