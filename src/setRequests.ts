import { body, json, assert, readLimited, HttpError, type Env } from './types';
import { securityHeaders, noindexRewriter } from './seo';

const PLANS = ['set', 'speaker', 'undecided'];
const SETS = ['1', '2-5', '6+'];
const USE_CASES = ['family', 'streamer', 'school', 'event', 'other'];
const LOCAL = /^[^\s@.]+(\.[^\s@.]+)*$/;
const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i;
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const MAX_BODY = 4_000;
// Urlencoded Japanese takes 9 bytes per character, so a 500-character message needs ~4.5 KB.
const FORM_MAX_BODY = 12_000;
const TOO_LARGE = '送信内容が大きすぎます';
const BUSY = '短い時間に送信が続いたため受け付けを止めています。';

// Messages for the no-JavaScript form post, shown at the top of the re-rendered form.
export const SET_ERRORS: Record<string, string> = {
  email: 'メールアドレスの形式が正しくありません。入力し直してください。',
  consent: '「お預かりする情報」への同意が必要です。',
  message: 'ひと言は500文字までにしてください。',
  invalid: '入力内容を確認して、もう一度送信してください。',
  size: '送信内容が大きすぎます。ひと言を短くしてください。',
  busy: BUSY + '10分ほどおいてもう一度お試しください。',
};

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

function errorCode(e: HttpError) {
  if (e.status === 429) return 'busy';
  if (e.status === 413) return 'size';
  if (e.message.includes('メール')) return 'email';
  if (e.message.includes('同意')) return 'consent';
  if (e.message.includes('ひと言')) return 'message';
  return 'invalid';
}

interface FormFields {
  email?: string;
  plan?: string;
  sets?: string;
  useCase?: string;
  message?: string;
  consent: boolean;
  hp_field?: string;
}

// A plain HTML form post (JavaScript disabled) sends urlencoded fields; map them to the JSON shape.
// Bodies up to 64 KB are parsed so an over-long message can still be echoed back (truncated).
async function formFields(req: Request) {
  const bytes = await readLimited(req, 64_000, TOO_LARGE);
  const f = new URLSearchParams(new TextDecoder().decode(bytes));
  const text = (name: string) => f.get(name) ?? undefined;
  const fields: FormFields = {
    email: text('email'),
    plan: text('plan'),
    sets: text('sets'),
    useCase: text('useCase'),
    message: text('message'),
    consent: f.get('consent') === 'on',
    hp_field: text('hp_field'),
  };
  return { fields, tooLarge: bytes.length > FORM_MAX_BODY };
}

// The no-JS error page: /set/ re-rendered with the message in the alert box at the top of the form
// (autofocused, so the browser scrolls to it) and the submitted values filled back in.
async function renderForm(
  req: Request,
  env: Env,
  e: HttpError,
  f: FormFields = { consent: false },
) {
  const code = errorCode(e);
  const url = new URL(req.url);
  const asset = await env.ASSETS.fetch(new Request(url.origin + '/set/'));
  const headers = new Headers(asset.headers);
  for (const h of ['Content-Length', 'ETag', 'Last-Modified']) headers.delete(h);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  if (code === 'busy') headers.set('Retry-After', '600');
  securityHeaders(headers, url, env);
  const pick = (v: string | undefined, list: string[]) => (v && list.includes(v) ? v : undefined);
  const email = (f.email ?? '').slice(0, 254);
  const plan = pick(f.plan, PLANS);
  const sets = pick(f.sets, SETS);
  const useCase = pick(f.useCase, USE_CASES);
  const message = (f.message ?? '').slice(0, 500);
  const select = (value: string | undefined): HTMLRewriterElementContentHandlers => ({
    element(el) {
      if (!value) return;
      if (el.getAttribute('value') === value) el.setAttribute('selected', '');
      else el.removeAttribute('selected');
    },
  });
  const rewriter = noindexRewriter()
    .on('#set-error', {
      element(el) {
        el.setInnerContent(SET_ERRORS[code]);
        el.setAttribute('autofocus', '');
      },
    })
    .on('#set-email', {
      element(el) {
        el.setAttribute('value', email);
        if (code === 'email') {
          el.setAttribute('aria-invalid', 'true');
          el.setAttribute('aria-describedby', 'set-error');
        }
      },
    })
    .on('input[name="plan"]', {
      element(el) {
        if (!plan) return;
        if (el.getAttribute('value') === plan) el.setAttribute('checked', '');
        else el.removeAttribute('checked');
      },
    })
    .on('#set-sets option', select(sets))
    .on('#set-use option', select(useCase))
    .on('#set-message', {
      element(el) {
        el.setInnerContent(message);
      },
    })
    .on('input[name="consent"]', {
      element(el) {
        if (f.consent) el.setAttribute('checked', '');
      },
    });
  return rewriter.transform(
    new Response(asset.body, {
      status: e.status === 413 || e.status === 429 ? e.status : 400,
      headers,
    }),
  );
}

export async function setRequests(req: Request, env: Env): Promise<Response> {
  assert(req.method === 'POST', 'Method not allowed', 405);
  assert(req.headers.get('Origin') === new URL(req.url).origin, 'Forbidden', 403);
  const form = !!req.headers
    .get('content-type')
    ?.toLowerCase()
    .startsWith('application/x-www-form-urlencoded');
  if (!form) {
    try {
      return await accept(req, env, await body(req, MAX_BODY, TOO_LARGE));
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 429) throw e;
      const res = json({ error: e.message }, 429);
      res.headers.set('Retry-After', '600');
      return res;
    }
  }
  let fields: FormFields | undefined;
  try {
    const parsed = await formFields(req);
    fields = parsed.fields;
    assert(!parsed.tooLarge, TOO_LARGE, 413);
    await accept(req, env, fields);
    // Post/Redirect/Get: the success page is /set/?registered=1 (rendered by publicPage).
    return new Response(null, {
      status: 303,
      headers: {
        Location: `${new URL(req.url).origin}/set/?registered=1#register`,
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
      },
    });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return renderForm(req, env, e, fields);
  }
}

async function accept(req: Request, env: Env, b: any): Promise<Response> {
  const now = Date.now();
  assert(b && typeof b === 'object', 'リクエストが不正です');
  const honeypot = typeof b.hp_field === 'string' && b.hp_field.length > 0;
  // Invalid requests (typos) are rejected without counting toward the rate limit.
  const r = honeypot ? null : validateSetRequest(b);
  if (!(await recordHit(req, env, now))) throw new HttpError(429, BUSY);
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
