import { HttpError, type Env } from './types';

/** Sliding-window limits, stored as hashed keys in set_request_hits (cleaned hourly by cron). */
export const LIMITS = {
  rooms: { max: 20, windowMs: 10 * 60_000, message: '対戦の作成が多すぎます' },
  // A full 46-card deck with audio is 92 uploads, plus media from a backup import.
  upload: { max: 200, windowMs: 10 * 60_000, message: 'アップロードが多すぎます' },
  voicevox: { max: 120, windowMs: 10 * 60_000, message: '音声の生成が多すぎます' },
  join: { max: 20, windowMs: 60_000, message: '参加の操作が多すぎます' },
  // Saving a deck (new or update) is a button press, never an autosave.
  decks: { max: 60, windowMs: 10 * 60_000, message: 'かるたの保存が多すぎます' },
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

/**
 * The client's network for per-address limits and kick bans: the IPv4 address, or the /64 prefix
 * of an IPv6 address (one home or phone usually gets a whole /64 and can rotate inside it).
 */
export function clientIp(req: Request) {
  return networkOf(req.headers.get('CF-Connecting-IP') || 'unknown');
}
export function networkOf(ip: string) {
  ip = ip.trim().toLowerCase().split('%')[0];
  if (!ip.includes(':')) return ip;
  const parts = (s: string) => (s ? s.split(':') : []);
  const [head, tail] = ip.split('::');
  let h = parts(head),
    t = tail === undefined ? [] : parts(tail);
  // IPv4-mapped / embedded IPv4 at the end (::ffff:192.0.2.1): that is the IPv4 client.
  const last = (t.length ? t : h).at(-1) ?? '';
  if (last.includes('.')) {
    const rest = [...h, ...t].slice(0, -1).map((x) => parseInt(x || '0', 16));
    if (rest.every((x) => x === 0 || x === 0xffff)) return last;
    if (t.length) t = [...t.slice(0, -1), '0', '0'];
    else h = [...h.slice(0, -1), '0', '0'];
  }
  if (tail === undefined && h.length !== 8) return ip;
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  if (full.length !== 8 || full.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return ip;
  return (
    full
      .slice(0, 4)
      .map((x) => parseInt(x, 16).toString(16))
      .join(':') + '::/64'
  );
}
