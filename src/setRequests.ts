import { body, json, assert, type Env } from './types';

const PLANS = ['set', 'speaker', 'undecided'];
const SETS = ['1', '2-5', '6+'];
const USE_CASES = ['family', 'streamer', 'school', 'event', 'other'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function setRequests(req: Request, env: Env): Promise<Response> {
  assert(req.method === 'POST', 'Method not allowed', 405);
  const b = await body(req, 4_000);
  assert(b && typeof b === 'object', 'リクエストが不正です');
  if (typeof b.website === 'string' && b.website.length > 0) return json({ ok: true }, 201);
  assert(typeof b.email === 'string', 'メールアドレスを入力してください');
  const email = b.email.trim().toLowerCase();
  assert(email.length <= 254 && EMAIL.test(email), 'メールアドレスの形式が正しくありません');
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
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO set_requests (id, email, plan, sets, use_case, message, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET plan = excluded.plan, sets = excluded.sets,
       use_case = excluded.use_case, message = excluded.message, updated_at = excluded.updated_at`,
  )
    .bind(crypto.randomUUID(), email, b.plan, b.sets, b.useCase, message || null, now, now)
    .run();
  return json({ ok: true }, 201);
}
