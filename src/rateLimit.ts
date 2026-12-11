import { HttpError, type Env } from './types';
import { hashHex } from './setRequests';

/** Sliding-window limits, stored as hashed keys in set_request_hits (cleaned daily by cron). */
export const LIMITS = {
  rooms: { max: 20, windowMs: 10 * 60_000, message: '対戦の作成が多すぎます' },
  upload: { max: 60, windowMs: 10 * 60_000, message: 'アップロードが多すぎます' },
  voicevox: { max: 120, windowMs: 10 * 60_000, message: '音声の生成が多すぎます' },
  join: { max: 20, windowMs: 60_000, message: '参加の操作が多すぎます' },
} as const;

/**
 * Records one hit for `id` (a user id, or a client IP) and throws 429 with Retry-After once the
 * window holds more than the limit. The raw id is never stored, only an HMAC of scope and id.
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
  // Insert first, then count including this hit, so concurrent requests cannot slip past.
  await env.DB.prepare('INSERT INTO set_request_hits (key, at) VALUES (?, ?)').bind(key, now).run();
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n, MIN(at) AS first FROM set_request_hits WHERE key = ? AND at >= ?',
  )
    .bind(key, now - windowMs)
    .first<{ n: number; first: number }>();
  if ((row?.n ?? 0) <= max) return;
  const wait = Math.max(1, Math.ceil(((row?.first ?? now) + windowMs - now) / 1000));
  throw new HttpError(
    429,
    `${message}。${wait >= 60 ? `${Math.ceil(wait / 60)}分` : `${wait}秒`}ほど待ってからもう一度お試しください`,
    { 'Retry-After': String(wait) },
  );
}

export function clientIp(req: Request) {
  return req.headers.get('CF-Connecting-IP') || 'unknown';
}
