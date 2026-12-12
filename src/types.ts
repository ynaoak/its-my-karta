export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  MEDIA: R2Bucket;
  ROOMS: DurableObjectNamespace;
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_JWT_KEY?: string;
  CLERK_AUTHORIZED_PARTIES?: string;
  VOICEVOX_ENGINE_URL?: string;
  VOICEVOX_API_KEY?: string;
  RATE_SALT?: string;
  /** Test harness only: raises the per-IP join limit for browser tests. */
  TEST_JOIN_LIMIT?: string;
}
export interface Card {
  id: string;
  kana: string;
  text: string;
  image: string;
  audio?: string;
  audioText?: string;
  credit?: string;
}
export interface Rules {
  mode: 'all' | 'time' | 'target';
  memorizeSeconds: number;
  durationSeconds: number;
  target: number;
}
export const KANA = [
  ...'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん',
];
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Extra response headers, e.g. Retry-After on 429. */
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}
/** JSON error response for an HttpError, with its extra headers. */
export function errorResponse(e: HttpError) {
  const r = json({ error: e.message }, e.status);
  for (const [k, v] of Object.entries(e.headers)) r.headers.set(k, v);
  return r;
}
// no-store by default (tickets, decks, personal data). Public, user-independent JSON such as
// /api/config passes 'no-cache' so the page stays eligible for the back/forward cache.
export function json(value: unknown, status = 200, cache: 'no-store' | 'no-cache' = 'no-store') {
  return Response.json(value, {
    status,
    headers: {
      'Cache-Control': cache,
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
export function assert(value: unknown, message: string, status = 400): asserts value {
  if (!value) throw new HttpError(status, message);
}
export function mediaPath(value: unknown, kind: string): value is string {
  return typeof value === 'string' && new RegExp(`^/api/media/${kind}/[a-f0-9]{64}$`).test(value);
}
export function cards(value: unknown, min = 0): Card[] {
  assert(
    Array.isArray(value) && value.length >= min && value.length <= KANA.length,
    `札は${min}〜46枚にしてください`,
  );
  const seen = new Set<string>();
  return value.map((c) => {
    assert(c && typeof c === 'object', '札が不正です');
    assert(KANA.includes(c.kana) && !seen.has(c.kana), 'かなは重複できません');
    seen.add(c.kana);
    assert(
      typeof c.text === 'string' && c.text.trim().length > 0 && c.text.length <= 200,
      '読み札は1〜200文字です',
    );
    assert(mediaPath(c.image, 'image'), '画像をアップロードしてください');
    assert(c.audio === undefined || mediaPath(c.audio, 'audio'), '音声URLが不正です');
    assert(
      c.credit === undefined || (typeof c.credit === 'string' && c.credit.length <= 500),
      'クレジットが不正です',
    );
    assert(
      c.audioText === undefined || (typeof c.audioText === 'string' && c.audioText.length <= 200),
      '音声テキストが不正です',
    );
    return {
      id: c.kana,
      kana: c.kana,
      text: c.text.trim(),
      image: c.image,
      ...(c.audio ? { audio: c.audio, audioText: c.audioText, credit: c.credit } : {}),
    };
  });
}
/** Stored for the fields a mode does not use (the setup form may send stale hidden values). */
export const DEFAULT_RULES = { durationSeconds: 300, target: 3 } as const;
export function rules(v: any): Rules {
  assert(v && ['all', 'time', 'target'].includes(v.mode), '勝利条件が不正です');
  // Only the fields the chosen mode uses are validated; the others are replaced by defaults.
  const checks = [
    ['memorizeSeconds', 0, 1800, '覚える時間は0〜30分にしてください'],
    ['durationSeconds', 10, 3600, '対戦時間は10秒〜60分にしてください', 'time'],
    ['target', 1, 46, '目標の枚数は1〜46枚にしてください', 'target'],
  ] as const;
  for (const [key, min, max, message, mode] of checks) {
    if (mode && mode !== v.mode) continue;
    assert(Number.isInteger(v[key]) && v[key] >= min && v[key] <= max, message);
  }
  return {
    mode: v.mode,
    memorizeSeconds: v.memorizeSeconds,
    durationSeconds: v.mode === 'time' ? v.durationSeconds : DEFAULT_RULES.durationSeconds,
    target: v.mode === 'target' ? v.target : DEFAULT_RULES.target,
  };
}
/**
 * Upper bound for a deck/room request body. A full deck is 46 cards of at most ~1,100 chars each
 * (text 200, audioText 200, credit 500, two 85-char media paths); with every character escaped
 * (6 bytes each) that is under ~270 KB, and the stored JSON stays far below D1's row limit.
 */
export const DECK_BODY_MAX = 300_000;
export const DECK_TOO_LARGE = 'かるたのデータが大きすぎます';
export async function body(req: Request, max = 100_000, tooLarge?: string): Promise<any> {
  assert(req.headers.get('content-type')?.startsWith('application/json'), 'JSONが必要です', 415);
  const bytes = await readLimited(req, max, tooLarge);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError(400, 'JSONが不正です');
  }
  // Every endpoint expects an object: null, arrays and primitives are rejected up front.
  assert(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    'リクエストの形式が正しくありません',
  );
  return value as any;
}
export async function readLimited(
  req: { body: ReadableStream<Uint8Array> | null },
  max: number,
  tooLarge = 'ファイルが大きすぎます',
): Promise<Uint8Array> {
  const r = req.body?.getReader();
  assert(r, '本文が必要です');
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const x = await r.read();
    if (x.done) break;
    size += x.value.length;
    if (size > max) {
      await r.cancel();
      throw new HttpError(413, tooLarge);
    }
    chunks.push(x.value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}
export async function checkMedia(env: Env, list: Card[]) {
  const paths = [...new Set(list.flatMap((c) => [c.image, ...(c.audio ? [c.audio] : [])]))];
  const objects = await Promise.all(paths.map((p) => env.MEDIA.head(p.replace('/api/media/', ''))));
  assert(objects.every(Boolean), '参照先の画像・音声がありません');
}
