import test from 'node:test';
import assert from 'node:assert/strict';
import { cards, rules, KANA, readLimited, HttpError } from '../src/types';
import { validateSetRequest } from '../src/setRequests';
import { sniff } from '../src/media';
import { contentSecurityPolicy } from '../src/seo';
import { VOICES } from '../src/voicevox-catalog';
const c = { kana: 'あ', text: 'あさ', image: '/api/media/image/' + 'a'.repeat(64) };
test('46音、空の下書き、対戦の最低枚数を検証', () => {
  assert.equal(KANA.length, 46);
  assert.deepEqual(cards([]), []);
  assert.throws(() => cards([], 2));
  assert.equal(cards([c])[0].id, 'あ');
});
test('重複・外部画像・SVG・過大な文章・不正な音声を拒否', () => {
  for (const list of [
    [c, c],
    [{ ...c, image: 'https://evil.test/a.png' }],
    [{ ...c, image: 'data:image/svg+xml,a' }],
    [{ ...c, text: 'あ'.repeat(201) }],
    [{ ...c, audio: 'javascript:alert(1)' }],
  ])
    assert.throws(() => cards(list));
});
test('勝利条件と制限時間を検証', () => {
  assert.equal(
    rules({ mode: 'all', memorizeSeconds: 0, durationSeconds: 60, target: 1 }).mode,
    'all',
  );
  // Stale hidden fields of other modes are ignored and stored as defaults.
  assert.deepEqual(rules({ mode: 'all', memorizeSeconds: 0, durationSeconds: 0, target: 99 }), {
    mode: 'all',
    memorizeSeconds: 0,
    durationSeconds: 300,
    target: 3,
  });
  assert.equal(
    rules({ mode: 'time', memorizeSeconds: 0, durationSeconds: 60, target: 'x' }).durationSeconds,
    60,
  );
  assert.equal(
    rules({ mode: 'target', memorizeSeconds: 0, durationSeconds: -5, target: 4 }).target,
    4,
  );
  for (const b of [
    { mode: 'other' },
    { mode: 'time', memorizeSeconds: -1, durationSeconds: 60, target: 1 },
    { mode: 'target', memorizeSeconds: 0, durationSeconds: 60, target: 47 },
  ])
    assert.throws(() => rules(b));
});
test('ファイル実体を判定しSVG/HTMLを拒否', () => {
  assert.equal(sniff(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), 'image'), 'image/png');
  assert.equal(sniff(new TextEncoder().encode('RIFFxxxxWAVEfmt '), 'audio'), 'audio/wav');
  assert.throws(() => sniff(new TextEncoder().encode('<svg onload="alert(1)">'), 'image'));
});
test('Content-Lengthのない過大なストリームも拒否', async () => {
  await assert.rejects(
    readLimited(new Request('https://x', { method: 'POST', body: 'abcdef' }), 3),
    (e: HttpError) => e.status === 413,
  );
});
test('商用利用に個別確認が必要な7キャラクターは選択不可、指定creditあり', () => {
  assert.equal(VOICES.length, 37);
  for (const v of VOICES) {
    assert.match(v.credit, /^VOICEVOX:/);
    assert.ok(v.terms.startsWith('http'));
    assert.ok(
      !['Voidoll', 'ぞん子', 'もち子さん', '後鬼', '青山龍星', 'ユーレイちゃん', 'No7'].includes(
        v.name,
      ),
    );
  }
});
const sr = { email: ' Foo@Example.com ', plan: 'set', sets: '1', useCase: 'family', consent: true };
test('事前登録: 正規化して受け付ける', () => {
  assert.deepEqual(validateSetRequest({ ...sr, message: ' よろしく ' }), {
    email: 'foo@example.com',
    plan: 'set',
    sets: '1',
    useCase: 'family',
    message: 'よろしく',
  });
  assert.equal(validateSetRequest({ ...sr, message: null }).message, '');
});
test('事前登録: 不正なメール・同意なし・不正な選択肢・長いひと言を拒否', () => {
  for (const email of [
    'a@b..c',
    'a..b@example.com',
    '.a@example.com',
    'a.@example.com',
    'a@.example.com',
    'a@example.',
    'a@example',
    'a@-b.com',
    'a b@example.com',
    'a@@example.com',
    '',
  ])
    assert.throws(
      () => validateSetRequest({ ...sr, email }),
      (e: HttpError) => e.status === 400,
      email,
    );
  assert.throws(() => validateSetRequest({ ...sr, email: 1 }));
  assert.throws(() => validateSetRequest({ ...sr, consent: undefined }));
  assert.throws(() => validateSetRequest({ ...sr, consent: 'true' }));
  assert.throws(() => validateSetRequest({ ...sr, plan: 'x' }));
  assert.throws(() => validateSetRequest({ ...sr, sets: '9' }));
  assert.throws(() => validateSetRequest({ ...sr, useCase: 'x' }));
  assert.throws(() => validateSetRequest({ ...sr, message: 'あ'.repeat(501) }));
  assert.throws(() => validateSetRequest({ ...sr, message: 5 }));
  assert.throws(() => validateSetRequest(null));
  assert.equal(validateSetRequest({ ...sr, message: 'あ'.repeat(500) }).message.length, 500);
});
test('事前登録: honeypotは呼び出し側で扱い、検証関数は本文のみを見る', () => {
  assert.equal(validateSetRequest({ ...sr, website: 'spam' }).email, 'foo@example.com');
});
test('CSP: Clerkキーがなければ外部スクリプトを許可せず、あればFrontend APIのホストだけを許可', () => {
  const plain = contentSecurityPolicy(new URL('http://127.0.0.1:8787/'), {});
  assert.match(plain, /^default-src 'self'; script-src 'self'; /);
  assert.match(plain, /connect-src 'self' data: blob: ws:\/\/127\.0\.0\.1:8787;/);
  assert.match(plain, /frame-src 'none'/);
  assert.ok(!plain.includes('clerk'));
  const key = 'pk_live_' + btoa('clerk.example.com$');
  const csp = contentSecurityPolicy(new URL('https://example.com/set/'), {
    CLERK_PUBLISHABLE_KEY: key,
  });
  assert.match(
    csp,
    /script-src 'self' https:\/\/clerk\.example\.com https:\/\/challenges\.cloudflare\.com;/,
  );
  assert.match(
    csp,
    /connect-src 'self' data: blob: wss:\/\/example\.com https:\/\/clerk\.example\.com;/,
  );
  assert.ok(!/script-src[^;]*unsafe/.test(csp));
  assert.equal(
    contentSecurityPolicy(new URL('https://example.com/'), { CLERK_PUBLISHABLE_KEY: 'pk_bad' }),
    plain.replace('ws://127.0.0.1:8787', 'wss://example.com'),
  );
});
test('対戦ルールの範囲エラーは日本語の項目名で返す（内部の識別子を出さない）', () => {
  const base = { mode: 'time', memorizeSeconds: 0, durationSeconds: 60, target: 1 };
  for (const [patch, message] of [
    [{ memorizeSeconds: 1801 }, '覚える時間は0〜30分にしてください'],
    [{ durationSeconds: 5 }, '対戦時間は10秒〜60分にしてください'],
    [{ mode: 'target', target: 47 }, '目標の枚数は1〜46枚にしてください'],
  ] as const)
    assert.throws(
      () => rules({ ...base, ...patch }),
      (e: Error) => e.message === message && !/[A-Za-z]/.test(e.message),
    );
});
