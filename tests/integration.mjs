import assert from 'node:assert/strict';
import { setup } from './harness.mjs';
const { mf, db, api } = await setup();
let checks = 0;
function ok() {
  checks++;
}
async function json(path, opts) {
  const r = await api(path, opts);
  const b = await r.json();
  assert.ok(r.ok, JSON.stringify(b));
  return b;
}
function monitor(ws) {
  const events = [];
  ws.accept();
  ws.addEventListener('message', (e) => {
    events.push(JSON.parse(e.data));
  });
  return {
    ws,
    events,
    async wait(fn) {
      const until = Date.now() + 7000;
      while (Date.now() < until) {
        const b = events.find(fn);
        if (b) return b;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('Missing state: ' + JSON.stringify(events.slice(-3)));
    },
  };
}
try {
  assert.equal((await api('/api/decks', { user: null })).status, 401);
  ok();
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
    'base64',
  );
  const image = (await json('/api/upload/image', { method: 'POST', raw: png })).url;
  const media = await api(image, { user: null });
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), png);
  assert.equal((await api('/api/upload/image', { method: 'POST', raw: '<svg/>' })).status, 415);
  ok();
  const wav = Buffer.alloc(100);
  wav.write('RIFF');
  wav.writeUInt32LE(92, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(22050, 24);
  wav.writeUInt32LE(44100, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(56, 40);
  const audio = (await json('/api/upload/audio', { method: 'POST', raw: wav })).url;
  const range = await api(audio, { headers: { Range: 'bytes=0-19' }, user: null });
  assert.equal(range.status, 206);
  assert.equal((await range.arrayBuffer()).byteLength, 20);
  ok();
  const cards = [
    { kana: 'あ', text: 'あさのひかり', image, audio, credit: '録音テスト' },
    { kana: 'い', text: 'いちご', image },
  ];
  const d = await json('/api/decks', { method: 'POST', data: { title: 'テストかるた', cards } });
  assert.equal(d.revision, 1);
  assert.equal((await api('/api/decks/' + d.id, { user: 'user_other' })).status, 404);
  assert.equal((await json('/api/decks', { user: 'user_other' })).decks.length, 0);
  ok();
  const updates = await Promise.all([
    api('/api/decks/' + d.id, { method: 'PUT', data: { title: '更新A', cards, revision: 1 } }),
    api('/api/decks/' + d.id, { method: 'PUT', data: { title: '更新B', cards, revision: 1 } }),
  ]);
  assert.deepEqual(updates.map((r) => r.status).sort(), [200, 409]);
  ok();
  assert.equal((await api('/api/decks/' + d.id, { method: 'DELETE' })).status, 428);
  assert.equal(
    (await api('/api/decks/' + d.id, { method: 'DELETE', headers: { 'If-Match': '1' } })).status,
    409,
  );
  ok();
  for (let i = 0; i < 21; i++)
    await json('/api/decks', { method: 'POST', data: { title: '空の下書き' + i, cards: [] } });
  const page = await json('/api/decks');
  assert.equal(page.decks.length, 20);
  const page2 = await json('/api/decks?cursor=' + encodeURIComponent(page.nextCursor));
  assert.equal(page2.decks.length, 2);
  assert.equal(new Set([...page.decks, ...page2.decks].map((x) => x.id)).size, 22);
  ok();
  assert.equal((await api('/api/rooms', { method: 'POST', user: null, data: {} })).status, 401);
  assert.equal(
    (
      await api('/api/rooms', {
        method: 'POST',
        headers: { Origin: 'https://evil.test' },
        data: {},
      })
    ).status,
    403,
  );
  ok();
  const ns = await mf.getDurableObjectNamespace('ROOMS');
  async function inspect(id) {
    return (await ns.get(ns.idFromString(id)).fetch('https://room/__inspect')).json();
  }
  async function room(mode = 'all', target = 1) {
    return json('/api/rooms', {
      method: 'POST',
      data: { cards, rules: { mode, memorizeSeconds: 0, durationSeconds: 10, target }, ttl: 60 },
    });
  }
  async function join(id, user, name) {
    const t = await json(`/api/rooms/${id}/join`, { method: 'POST', user, data: { name } });
    const r = await api(`/api/rooms/${id}/ws?ticket=${t.ticket}`, {
      user: null,
      headers: { Upgrade: 'websocket' },
    });
    assert.equal(r.status, 101);
    const m = monitor(r.webSocket);
    m.id = t.playerId;
    m.resume = t.resume;
    await m.wait((e) => e.type === 'state');
    return m;
  }
  async function gone(id) {
    assert.deepEqual(await inspect(id), { entries: [], alarm: null });
    assert.equal(
      (await api(`/api/rooms/${id}/join`, { method: 'POST', user: null, data: { name: '後から' } }))
        .status,
      410,
    );
    assert.ok((await json('/api/decks/' + d.id)).cards.length);
    ok();
  }
  const r = await room();
  const host = await join(r.id, 'user_host', '主催者'),
    guest = await join(r.id, null, 'ゲスト');
  guest.ws.send(JSON.stringify({ type: 'start' }));
  await guest.wait((e) => e.type === 'error');
  host.ws.send(JSON.stringify({ type: 'start' }));
  let state = await host.wait((e) => e.phase === 'play' && e.prompt);
  assert.equal(state.prompt.id, undefined);
  assert.equal(state.lastTake, null);
  const current = cards.find((c) => c.text === state.prompt.text).kana;
  for (const m of [host, guest])
    m.ws.send(JSON.stringify({ type: 'tap', card: current, round: state.round }));
  const one = await host.wait((e) => e.type === 'state' && e.taken?.length === 1);
  assert.equal(
    one.players.reduce((s, p) => s + p.score, 0),
    1,
  );
  assert.equal(one.lastTake.card, current);
  assert.ok([host.id, guest.id].includes(one.lastTake.player));
  assert.equal(one.lastTake.round, state.round);
  assert.equal(one.players.find((p) => p.id === one.lastTake.player)?.score, 1);
  assert.equal(
    (await guest.wait((e) => e.type === 'state' && e.taken?.length === 1)).lastTake.player,
    one.lastTake.player,
  );
  ok();
  state = await host.wait((e) => e.phase === 'play' && e.round === 2 && e.prompt);
  host.ws.send(
    JSON.stringify({
      type: 'tap',
      card: cards.find((c) => c.text === state.prompt.text).kana,
      round: state.round,
    }),
  );
  const final = await host.wait((e) => e.phase === 'ended');
  assert.equal(
    final.players.reduce((s, p) => s + p.score, 0),
    2,
  );
  await gone(r.id);
  const t = await room('target');
  const h = await join(t.id, 'user_host', '先取');
  h.ws.send(JSON.stringify({ type: 'start' }));
  state = await h.wait((e) => e.phase === 'play');
  h.ws.send(
    JSON.stringify({
      type: 'tap',
      card: cards.find((c) => c.text === state.prompt.text).kana,
      round: state.round,
    }),
  );
  await h.wait((e) => e.phase === 'ended' && e.reason === 'target');
  await gone(t.id);
  const timed = await room('time'),
    ht = await join(timed.id, 'user_host', '時間');
  ht.ws.send(JSON.stringify({ type: 'start' }));
  await ht.wait((e) => e.phase === 'play');
  await ns.get(ns.idFromString(timed.id)).fetch('https://room/__time');
  await ht.wait((e) => e.phase === 'ended' && e.reason === 'time');
  await gone(timed.id);
  const exp = await room();
  await ns.get(ns.idFromString(exp.id)).fetch('https://room/__expiry');
  await new Promise((r) => setTimeout(r, 250));
  await gone(exp.id);
  const end = await room(),
    he = await join(end.id, 'user_host', '終了');
  he.ws.send(JSON.stringify({ type: 'end' }));
  await he.wait((e) => e.phase === 'ended' && e.reason === 'host');
  await gone(end.id);
  // Resume after a drop mid-game, and お手つき lockout for the current card.
  const rr = await room();
  const rh = await join(rr.id, 'user_host', '再接続'),
    rg = await join(rr.id, null, 'お手つき');
  assert.match(rh.resume, /^[a-f0-9]{64}$/);
  rh.ws.send(JSON.stringify({ type: 'start' }));
  state = await rg.wait((e) => e.phase === 'play' && e.prompt);
  const kanaOf = (s) => cards.find((c) => c.text === s.prompt.text).kana;
  const wrong = (s) => cards.find((c) => c.text !== s.prompt.text).kana;
  rg.ws.send(JSON.stringify({ type: 'tap', card: wrong(state), round: state.round }));
  const miss = await rg.wait((e) => e.type === 'miss');
  assert.deepEqual(miss, {
    type: 'miss',
    message: 'お手つき。この札は次の札まで取れません',
    lockedOut: true,
    round: state.round,
  });
  assert.equal((await rg.wait((e) => e.type === 'state' && e.lockedOut)).round, state.round);
  const seen = await rh.wait(
    (e) => e.type === 'state' && e.players.some((p) => p.id === rg.id && p.lockedOut),
  );
  assert.equal(seen.lockedOut, false);
  await new Promise((r) => setTimeout(r, 250));
  rg.ws.send(JSON.stringify({ type: 'tap', card: kanaOf(state), round: state.round }));
  assert.deepEqual(await rg.wait((e) => e.type === 'error'), {
    type: 'error',
    message: 'お手つきのため、次の札まで取れません',
    lockedOut: true,
  });
  rh.ws.send(JSON.stringify({ type: 'tap', card: kanaOf(state), round: state.round }));
  await rh.wait((e) => e.type === 'state' && e.players.find((p) => p.id === rh.id).score === 1);
  state = await rg.wait((e) => e.type === 'state' && e.round === 2 && e.prompt);
  assert.ok(state.players.every((p) => !p.lockedOut));
  assert.equal(state.lockedOut, false);
  // Everyone connected misses: the card stays on the board and the next one is read.
  for (const m of [rh, rg])
    m.ws.send(JSON.stringify({ type: 'tap', card: wrong(state), round: state.round }));
  const skipped = await rg.wait((e) => e.type === 'state' && e.round === 3 && e.prompt);
  assert.equal(skipped.taken.length, 1);
  rh.ws.close();
  await rg.wait(
    (e) => e.type === 'state' && e.players.find((p) => p.id === rh.id)?.connected === false,
  );
  const resume = (data) => api(`/api/rooms/${rr.id}/resume`, { method: 'POST', user: null, data });
  for (const bad of [
    { playerId: rh.id, resume: 'f'.repeat(64) },
    { playerId: rg.id, resume: rh.resume },
    { playerId: rh.id, resume: rh.resume.slice(1) },
    { playerId: rh.id },
  ]) {
    const res = await resume(bad);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, '再接続できません。もう一度参加してください');
  }
  const connect = async (ticket) => {
    const res = await api(`/api/rooms/${rr.id}/ws?ticket=${ticket}`, {
      user: null,
      headers: { Upgrade: 'websocket' },
    });
    assert.equal(res.status, 101);
    const m = monitor(res.webSocket);
    return m;
  };
  const back = await (await resume({ playerId: rh.id, resume: rh.resume })).json();
  assert.equal(back.playerId, rh.id);
  const rh2 = await connect(back.ticket);
  const resumed = await rh2.wait((e) => e.type === 'state');
  const me = resumed.players.find((p) => p.id === rh.id);
  assert.deepEqual([me.score, me.host, me.connected, resumed.phase], [1, true, true, 'play']);
  // The ticket is single-use; a second resume replaces the first socket (code 4000).
  assert.equal(
    (
      await api(`/api/rooms/${rr.id}/ws?ticket=${back.ticket}`, {
        user: null,
        headers: { Upgrade: 'websocket' },
      })
    ).status,
    403,
  );
  const again = await (await resume({ playerId: rh.id, resume: rh.resume })).json();
  const rh3 = await connect(again.ticket);
  await rh3.wait((e) => e.type === 'state');
  // The replaced socket is closed server-side (code 4000) and gets no further broadcasts.
  const before = rh2.events.length;
  rg.ws.send(JSON.stringify({ type: 'tap', card: wrong(skipped), round: skipped.round }));
  const after = await rh3.wait(
    (e) => e.type === 'state' && e.players.find((p) => p.id === rg.id)?.lockedOut,
  );
  assert.equal(rh2.events.length, before);
  // The late close of the replaced socket must not mark the resumed host as disconnected.
  assert.equal(after.players.find((p) => p.id === rh.id).connected, true);
  rh3.ws.send(JSON.stringify({ type: 'end' }));
  await rg.wait((e) => e.phase === 'ended' && e.reason === 'host');
  await gone(rr.id);
  // A 64-hex string that is not an ID this namespace issued: 404, not 500.
  const fake = await api(`/api/rooms/${'0'.repeat(64)}/join`, {
    method: 'POST',
    user: null,
    data: { name: 'x' },
  });
  assert.equal(fake.status, 404);
  assert.equal((await fake.json()).error, '招待URLを確認してください');
  // Range errors name the setting in Japanese, not the field identifier.
  const outOfRange = await api('/api/rooms', {
    method: 'POST',
    data: { cards, rules: { mode: 'time', memorizeSeconds: 0, durationSeconds: 5, target: 1 } },
  });
  assert.equal(outOfRange.status, 400);
  assert.equal((await outOfRange.json()).error, '対戦時間は10秒〜60分にしてください');
  const config = await api('/api/config', { user: null });
  assert.equal(config.headers.get('X-Content-Type-Options'), 'nosniff');
  ok();
  assert.equal((await json('/api/voicevox/voices', { user: null })).voices.length, 37);
  assert.equal(
    (
      await api('/api/voicevox/generate', {
        method: 'POST',
        data: { text: 'あ', uuid: '0ebe2c7d-96f3-4f0e-a2e3-ae13fe27c403' },
      })
    ).status,
    503,
  );
  assert.equal((await json('/api/tts/config', { user: null })).ready, false);
  ok();
  let ipCounter = 0;
  const reg = (data, headers = {}) =>
    api('/api/set-requests', {
      method: 'POST',
      user: null,
      data,
      headers: {
        Origin: 'https://karta.test',
        'CF-Connecting-IP': '203.0.113.' + (++ipCounter % 250),
        ...headers,
      },
    });
  const valid = {
    email: ' Foo@Example.com ',
    plan: 'set',
    sets: '2-5',
    useCase: 'family',
    message: ' よろしく ',
    consent: true,
  };
  const count = async (where = '') =>
    (await db.prepare('SELECT COUNT(*) AS n FROM set_requests ' + where).first()).n;
  let sr = await reg(valid);
  assert.equal(sr.status, 201);
  assert.deepEqual(await sr.json(), { ok: true });
  let row = await db.prepare('SELECT * FROM set_requests').first();
  assert.equal(row.email, 'foo@example.com');
  assert.equal(row.message, 'よろしく');
  sr = await reg({ ...valid, email: 'foo@example.com', plan: 'speaker', sets: '6+', message: '' });
  assert.equal(sr.status, 201);
  assert.deepEqual(await sr.json(), { ok: true });
  assert.equal(await count(), 1);
  row = await db.prepare('SELECT * FROM set_requests').first();
  assert.equal(row.plan, 'set');
  assert.equal(row.sets, '2-5');
  assert.equal(row.message, 'よろしく');
  assert.equal((await reg({ ...valid, email: 'not-an-email' })).status, 400);
  assert.equal((await reg({ ...valid, plan: 'x' })).status, 400);
  assert.equal((await reg({ ...valid, message: 'あ'.repeat(501) })).status, 400);
  assert.equal((await reg({ ...valid, consent: undefined })).status, 400);
  assert.equal((await reg({ ...valid, consent: 'true' })).status, 400);
  sr = await reg({ ...valid, email: 'bot@example.com', hp_field: 'http://spam.example' });
  assert.equal(sr.status, 201);
  assert.equal(await count("WHERE email = 'bot@example.com'"), 0);
  sr = await reg({ ...valid, email: 'evil@example.com' }, { Origin: 'https://evil.example' });
  assert.equal(sr.status, 403);
  assert.equal(await count("WHERE email = 'evil@example.com'"), 0);
  sr = await api('/api/set-requests', { method: 'POST', user: null, data: valid });
  assert.equal(sr.status, 403);
  assert.equal((await api('/api/set-requests', { user: null })).status, 405);
  const limited = { 'CF-Connecting-IP': '198.51.100.7' };
  for (let i = 0; i < 5; i++)
    assert.equal((await reg({ ...valid, email: `rate${i}@example.com` }, limited)).status, 201);
  sr = await reg({ ...valid, email: 'rate5@example.com' }, limited);
  assert.equal(sr.status, 429);
  assert.ok((await sr.json()).error);
  assert.equal(sr.headers.get('Retry-After'), '600');
  assert.equal(await count("WHERE email = 'rate5@example.com'"), 0);
  assert.equal((await reg({ ...valid, hp_field: 'x' }, limited)).status, 429);
  assert.equal((await reg({ ...valid, email: 'other-ip@example.com' })).status, 201);
  const typo = { 'CF-Connecting-IP': '198.51.100.8' };
  for (let i = 0; i < 6; i++)
    assert.equal((await reg({ ...valid, email: 'bad-email' }, typo)).status, 400);
  assert.equal((await reg({ ...valid, email: 'after-typos@example.com' }, typo)).status, 201);
  const hits = (await db.prepare('SELECT key FROM set_request_hits').all()).results;
  assert.ok(hits.length >= 7);
  assert.ok(hits.every((h) => /^[a-f0-9]{64}$/.test(h.key)));
  ok();
  const sched = await (await mf.getWorker()).scheduled({ cron: '17 * * * *' });
  assert.equal(sched.outcome, 'ok');
  assert.equal(
    (await db.prepare('SELECT COUNT(*) AS n FROM set_request_hits').first()).n,
    hits.length,
  );
  await db
    .prepare('INSERT INTO set_request_hits (key, at) VALUES (?, ?)')
    .bind('old', Date.now() - 25 * 3600_000)
    .run();
  assert.equal((await (await mf.getWorker()).scheduled({ cron: '17 * * * *' })).outcome, 'ok');
  assert.equal(
    (await db.prepare("SELECT COUNT(*) AS n FROM set_request_hits WHERE key = 'old'").first()).n,
    0,
  );
  assert.equal(
    (await db.prepare('SELECT COUNT(*) AS n FROM set_request_hits').first()).n,
    hits.length,
  );
  // No-JS form post: urlencoded body. Success: 303 to /set/?registered=1. Errors: the /set/ page
  // re-rendered with the message at the top of the form and the submitted values filled in.
  const formReg = (fields, headers = {}) =>
    mf.dispatchFetch('https://karta.test/api/set-requests', {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams(fields).toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://karta.test',
        'CF-Connecting-IP': '203.0.113.' + (++ipCounter % 250),
        ...headers,
      },
    });
  const formValid = {
    email: 'Form@Example.com',
    plan: 'speaker',
    sets: '6+',
    useCase: 'school',
    message: ' フォームから ',
    consent: 'on',
    hp_field: '',
  };
  const location = (r) => {
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('Cache-Control'), 'no-store');
    return r.headers.get('Location');
  };
  sr = await formReg(formValid);
  assert.equal(location(sr), 'https://karta.test/set/?registered=1#register');
  row = await db.prepare("SELECT * FROM set_requests WHERE email = 'form@example.com'").first();
  assert.equal(row.plan, 'speaker');
  assert.equal(row.use_case, 'school');
  assert.equal(row.message, 'フォームから');
  const errorPage = async (r, status, message) => {
    assert.equal(r.status, status);
    assert.match(r.headers.get('Content-Type'), /text\/html/);
    assert.equal(r.headers.get('Cache-Control'), 'no-store');
    assert.match(r.headers.get('X-Robots-Tag'), /noindex/);
    assert.match(r.headers.get('Content-Security-Policy'), /default-src 'self'/);
    const html = await r.text();
    assert.match(html, /name="robots" content="noindex, nofollow"/);
    const box = html.match(/<p class="set-message set-error" id="set-error"[^>]*>([^<]*)<\/p>/);
    assert.ok(box, 'alert box at the top of the form');
    assert.match(box[0], /autofocus/);
    assert.equal(box[1], message);
    assert.ok(html.indexOf('id="set-error"') < html.indexOf('id="set-email"'));
    return html;
  };
  let html = await errorPage(
    await formReg({
      ...formValid,
      email: 'form-bad"><script>x</script>',
      message: '<b>こんにちは</b>',
    }),
    400,
    'メールアドレスの形式が正しくありません。入力し直してください。',
  );
  // The quote is escaped, so the value stays inside the attribute (<, > are harmless there).
  assert.ok(html.includes('value="form-bad&quot;><script>x</script>"'));
  assert.equal(html.split('<script>x</script>').length, 2);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /&lt;b&gt;こんにちは&lt;\/b&gt;<\/textarea>/);
  assert.match(html, /value="speaker" checked/);
  assert.ok(!/value="undecided"\s+checked/.test(html));
  assert.match(html, /<option value="6\+" selected/);
  assert.match(html, /<option value="school" selected/);
  assert.match(html, /name="consent" required checked/);
  const { consent: _omit, ...noConsent } = formValid;
  html = await errorPage(
    await formReg({ ...noConsent, email: 'form-noconsent@example.com' }),
    400,
    '「お預かりする情報」への同意が必要です。',
  );
  assert.match(html, /value="form-noconsent@example.com"/);
  assert.ok(!/name="consent" required checked/.test(html));
  await errorPage(
    await formReg({ ...formValid, email: 'form-plan@example.com', plan: 'x' }),
    400,
    '入力内容を確認して、もう一度送信してください。',
  );
  html = await errorPage(
    await formReg({ ...formValid, email: 'form-long@example.com', message: 'あ'.repeat(501) }),
    400,
    'ひと言は500文字までにしてください。',
  );
  assert.ok(html.includes('あ'.repeat(500) + '</textarea>'));
  html = await errorPage(
    await formReg({ ...formValid, email: 'form-big@example.com', message: 'あ'.repeat(5000) }),
    413,
    '送信内容が大きすぎます。ひと言を短くしてください。',
  );
  assert.match(html, /value="form-big@example.com"/);
  assert.equal(await count("WHERE email LIKE 'form-%'"), 0);
  // A full 500-character Japanese message fits the urlencoded limit.
  sr = await formReg({ ...formValid, email: 'form-max@example.com', message: 'あ'.repeat(500) });
  assert.equal(location(sr), 'https://karta.test/set/?registered=1#register');
  assert.equal(await count("WHERE email = 'form-max@example.com'"), 1);
  sr = await formReg({ ...formValid, email: 'form-bot@example.com', hp_field: 'spam' });
  assert.equal(location(sr), 'https://karta.test/set/?registered=1#register');
  assert.equal(await count("WHERE email = 'form-bot@example.com'"), 0);
  sr = await formReg(
    { ...formValid, email: 'form-evil@example.com' },
    { Origin: 'https://evil.example' },
  );
  assert.equal(sr.status, 403);
  assert.equal(await count("WHERE email = 'form-evil@example.com'"), 0);
  const formLimited = { 'CF-Connecting-IP': '198.51.100.9' };
  for (let i = 0; i < 5; i++)
    location(await formReg({ ...formValid, email: `form-rate${i}@example.com` }, formLimited));
  sr = await formReg({ ...formValid, email: 'form-rate5@example.com' }, formLimited);
  assert.equal(sr.headers.get('Retry-After'), '600');
  await errorPage(
    sr,
    429,
    '短い時間に送信が続いたため受け付けを止めています。10分ほどおいてもう一度お試しください。',
  );
  assert.equal(await count("WHERE email = 'form-rate5@example.com'"), 0);
  assert.equal(
    (await reg({ ...valid, email: 'json-after-form@example.com' }, formLimited)).status,
    429,
  );
  const big = await reg({ ...valid, message: 'あ'.repeat(5000) });
  assert.equal(big.status, 413);
  assert.equal((await big.json()).error, '送信内容が大きすぎます');
  ok();
  console.log(
    `PASS ${checks} integration groups: real D1, R2, Clerk JWT verification, concurrent capture, all/time/target/host/expiry deletion`,
  );
} finally {
  await mf.dispose();
}
