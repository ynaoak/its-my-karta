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
  // Unsatisfiable (starts at or past the end): 416 with the size; malformed: the whole file.
  for (const r of ['bytes=100-', 'bytes=500-600', 'bytes=-0']) {
    const res = await api(audio, { headers: { Range: r }, user: null });
    assert.equal(res.status, 416, r);
    assert.equal(res.headers.get('Content-Range'), 'bytes */100');
    await res.arrayBuffer();
  }
  for (const r of ['bytes=5-2', 'bytes=abc', 'bytes=0-1,4-5', 'items=0-1']) {
    const res = await api(audio, { headers: { Range: r }, user: null });
    assert.equal(res.status, 200, r);
    assert.equal(res.headers.get('Content-Range'), null);
    assert.equal((await res.arrayBuffer()).byteLength, 100);
  }
  // Chrome <audio> always opens with `bytes=0-`: the whole file as a 206.
  const open0 = await api(audio, { headers: { Range: 'bytes=0-' }, user: null });
  assert.equal(open0.status, 206);
  assert.equal(open0.headers.get('Content-Range'), 'bytes 0-99/100');
  assert.equal((await open0.arrayBuffer()).byteLength, 100);
  const tail = await api(audio, { headers: { Range: 'bytes=90-500' }, user: null });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get('Content-Range'), 'bytes 90-99/100');
  assert.equal((await tail.arrayBuffer()).byteLength, 10);
  // HEAD: headers from head() only (no body), with the same range answers as GET.
  const headOf = async (headers) => {
    const res = await api(audio, { method: 'HEAD', headers, user: null });
    assert.equal((await res.arrayBuffer()).byteLength, 0);
    return res;
  };
  const head = await headOf({});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), '100');
  assert.equal(head.headers.get('Content-Type'), 'audio/wav');
  assert.equal(head.headers.get('Accept-Ranges'), 'bytes');
  assert.ok(head.headers.get('ETag'));
  for (const [r, cr, len] of [
    ['bytes=0-19', 'bytes 0-19/100', '20'],
    ['bytes=90-500', 'bytes 90-99/100', '10'],
    ['bytes=-30', 'bytes 70-99/100', '30'],
    ['bytes=-500', 'bytes 0-99/100', '100'],
  ]) {
    const res = await headOf({ Range: r });
    assert.equal(res.status, 206, r);
    assert.equal(res.headers.get('Content-Range'), cr, r);
    assert.equal(res.headers.get('Content-Length'), len, r);
  }
  for (const r of ['bytes=100-', 'bytes=-0']) {
    const res = await headOf({ Range: r });
    assert.equal(res.status, 416, r);
    assert.equal(res.headers.get('Content-Range'), 'bytes */100');
  }
  const headBad = await headOf({ Range: 'bytes=0-1,4-5' });
  assert.equal(headBad.status, 200);
  assert.equal(headBad.headers.get('Content-Range'), null);
  assert.equal((await headOf({ 'If-None-Match': head.headers.get('ETag') })).status, 304);
  const headMissing = await api(audio.replace(/[a-f0-9]{64}$/, '0'.repeat(64)), {
    method: 'HEAD',
    user: null,
  });
  assert.equal(headMissing.status, 404);
  await headMissing.arrayBuffer();
  // A range on a missing file is a 404, not a 416.
  const rangeMissing = await api(audio.replace(/[a-f0-9]{64}$/, '0'.repeat(64)), {
    headers: { Range: 'bytes=0-1' },
    user: null,
  });
  assert.equal(rangeMissing.status, 404);
  await rangeMissing.arrayBuffer();
  ok();
  {
    // R2 operation counts (fixture-only hook): a ranged GET is one get() and no head().
    const r2 = async (q) => (await mf.dispatchFetch('https://karta.test/__media?' + q)).json();
    const counted = async (path, headers, next) => {
      await r2('reset=1&next=' + (next ?? 'none'));
      const res = await api(path, { headers, user: null });
      const body = Buffer.from(await res.arrayBuffer());
      const { head, get } = await r2('');
      await r2('next=none');
      return { res, body, head, get };
    };
    const missing = audio.replace(/[a-f0-9]{64}$/, '0'.repeat(64));
    const one = await counted(audio, { Range: 'bytes=0-' });
    assert.deepEqual([one.res.status, one.get, one.head], [206, 1, 0]);
    const oneOut = await counted(audio, { Range: 'bytes=100-' });
    assert.deepEqual([oneOut.res.status, oneOut.get, oneOut.head], [416, 1, 0]);
    const plain = await counted(audio, {});
    assert.deepEqual([plain.res.status, plain.get, plain.head], [200, 1, 0]);
    // get() returns null for a ranged request: head() decides 404, 416 or the whole file.
    const nullOut = await counted(audio, { Range: 'bytes=100-' }, 'null');
    assert.equal(nullOut.res.status, 416);
    assert.equal(nullOut.res.headers.get('Content-Range'), 'bytes */100');
    assert.deepEqual([nullOut.get, nullOut.head], [1, 1]);
    const nullIn = await counted(audio, { Range: 'bytes=0-19' }, 'null');
    assert.equal(nullIn.res.status, 200);
    assert.equal(nullIn.body.length, 100);
    assert.deepEqual([nullIn.get, nullIn.head], [2, 1]);
    const nullMissing = await counted(missing, { Range: 'bytes=0-1' }, 'null');
    assert.deepEqual([nullMissing.res.status, nullMissing.head], [404, 1]);
    // get() throws for a ranged request: never a 500.
    const throwIn = await counted(audio, { Range: 'bytes=0-19' }, 'throw');
    assert.equal(throwIn.res.status, 200);
    assert.equal(throwIn.body.length, 100);
    assert.deepEqual([throwIn.get, throwIn.head], [2, 1]);
    const throwOut = await counted(audio, { Range: 'bytes=500-' }, 'throw');
    assert.equal(throwOut.res.status, 416);
    assert.equal(throwOut.res.headers.get('Content-Range'), 'bytes */100');
    assert.deepEqual([throwOut.get, throwOut.head], [1, 1]);
    const throwMissing = await counted(missing, { Range: 'bytes=0-1' }, 'throw');
    assert.deepEqual([throwMissing.res.status, throwMissing.head], [404, 1]);
    // HEAD requests use head() only.
    await r2('reset=1');
    const h = await api(audio, { method: 'HEAD', user: null });
    await h.arrayBuffer();
    const hs = await r2('');
    assert.deepEqual([h.status, hs.get, hs.head], [200, 0, 1]);
  }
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
  // At most 200 saved decks per account (counted in the INSERT itself); deleting frees room.
  const filler = db.prepare(
    "INSERT INTO decks(id,owner_user_id,title,cards_json,created_at,updated_at) VALUES(?,'user_other','うめ','[]',1,1)",
  );
  await db.batch(Array.from({ length: 199 }, () => filler.bind(crypto.randomUUID())));
  const lastDeck = await json('/api/decks', {
    method: 'POST',
    user: 'user_other',
    data: { title: '200こめ', cards: [] },
  });
  const overCap = await api('/api/decks', {
    method: 'POST',
    user: 'user_other',
    data: { title: '201こめ', cards: [] },
  });
  assert.equal(overCap.status, 409);
  assert.match((await overCap.json()).error, /^保存できるかるたは200個までです/);
  assert.equal(
    (
      await api('/api/decks/' + lastDeck.id, {
        method: 'DELETE',
        user: 'user_other',
        headers: { 'If-Match': '1' },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await api('/api/decks', {
        method: 'POST',
        user: 'user_other',
        data: { title: 'あいた', cards: [] },
      })
    ).status,
    201,
  );
  await db.prepare("DELETE FROM decks WHERE owner_user_id = 'user_other'").run();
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
  // A maximal valid deck (every field at its limit, control characters escaped to 6 bytes each)
  // is far over the old 100 KB default but must still be accepted by /api/decks and /api/rooms.
  {
    const kana = [
      ...'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん',
    ];
    assert.equal(kana.length, 46);
    const maximal = kana.map((k) => ({
      kana: k,
      text: '\u0001'.repeat(199) + 'あ',
      image,
      audio,
      audioText: '\u0001'.repeat(200),
      credit: '\u0001'.repeat(500),
    }));
    const size = Buffer.byteLength(JSON.stringify({ title: 'あ'.repeat(80), cards: maximal }));
    assert.ok(size > 200_000 && size < 300_000, `maximal body ${size} bytes`);
    const saved = await json('/api/decks', {
      method: 'POST',
      user: 'user_other',
      data: { title: 'あ'.repeat(80), cards: maximal },
    });
    assert.equal(saved.cards.length, 46);
    const loaded = await json('/api/decks/' + saved.id, { user: 'user_other' });
    assert.equal(loaded.cards[0].credit.length, 500);
    const updated = await json('/api/decks/' + saved.id, {
      method: 'PUT',
      user: 'user_other',
      data: { title: 'あ', cards: maximal, revision: 1 },
    });
    assert.equal(updated.revision, 2);
    const rm = await json('/api/rooms', {
      method: 'POST',
      user: 'user_other',
      data: {
        cards: maximal,
        rules: { mode: 'all', memorizeSeconds: 0, durationSeconds: 10, target: 1 },
        ttl: 60,
      },
    });
    assert.ok(rm.id);
    await db.prepare("DELETE FROM decks WHERE owner_user_id = 'user_other'").run();
    for (const path of ['/api/decks', '/api/rooms']) {
      const huge = await api(path, {
        method: 'POST',
        user: 'user_other',
        data: { title: 'x', cards: [], pad: 'x'.repeat(400_000) },
      });
      assert.equal(huge.status, 413, path);
      assert.equal((await huge.json()).error, 'かるたのデータが大きすぎます');
    }
  }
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
  // After the end only a results snapshot is left (names + scores), deleted by an alarm.
  // Only a player of that game (valid resume token) gets it; the invite URL alone does not.
  async function gone(id, member) {
    const left = await inspect(id);
    assert.deepEqual(left.entries, ['final']);
    assert.ok(left.alarm > Date.now() + 9 * 60_000 && left.alarm <= Date.now() + 10 * 60_000);
    const late = await api(`/api/rooms/${id}/join`, {
      method: 'POST',
      user: null,
      data: { name: '後から' },
    });
    assert.equal(late.status, 410);
    assert.deepEqual(await late.json(), {
      error: 'この対戦は終了または期限切れです',
      phase: 'ended',
    });
    const status = await api(`/api/rooms/${id}/status`, { user: null });
    assert.equal(status.status, 410);
    assert.equal((await status.json()).final, undefined);
    if (!member) {
      ok();
      return;
    }
    const resumeEnded = (resume) =>
      api(`/api/rooms/${id}/resume`, {
        method: 'POST',
        user: null,
        data: { playerId: member.id, resume },
      });
    const wrong = await resumeEnded('f'.repeat(64));
    assert.equal(wrong.status, 410);
    assert.equal((await wrong.json()).final, undefined);
    const mine = await resumeEnded(member.resume);
    assert.equal(mine.status, 410);
    const { final } = await mine.json();
    assert.equal(final.phase, 'ended');
    assert.equal(final.tokens, undefined);
    for (const p of final.players)
      assert.deepEqual(Object.keys(p).sort(), ['host', 'id', 'name', 'score']);
    assert.ok((await json('/api/decks/' + d.id)).cards.length);
    ok();
    return final;
  }
  async function purged(id) {
    await ns.get(ns.idFromString(id)).fetch('https://room/__finalExpire');
    for (let i = 0; i < 50 && (await inspect(id)).entries.length; i++)
      await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await inspect(id), { entries: [], alarm: null });
    const status = await api(`/api/rooms/${id}/status`, { user: null });
    assert.equal(status.status, 410);
    assert.equal((await status.json()).final, undefined);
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
  const firstFinal = await gone(r.id, guest);
  assert.equal(firstFinal.reason, 'all');
  assert.equal(firstFinal.cancelled, false);
  assert.equal(firstFinal.notStarted, false);
  assert.equal(final.cancelled, false);
  assert.equal(
    firstFinal.players.reduce((n, p) => n + p.score, 0),
    2,
  );
  assert.equal(firstFinal.taken.length, 2);
  await purged(r.id);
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
  assert.equal((await gone(t.id, h)).reason, 'target');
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
  // The invite TTL only limits the lobby: on start the room is kept until the game can end.
  // TTL 75 s, started 50 s in, 10-minute time game: it ends by time, not by expiry.
  const uncounted = () =>
    db
      .prepare(
        'UPDATE set_request_hits SET at = 0 WHERE rowid = (SELECT MAX(rowid) FROM set_request_hits)',
      )
      .run();
  const long = await json('/api/rooms', {
    method: 'POST',
    data: { cards, rules: { mode: 'time', memorizeSeconds: 0, durationSeconds: 600 }, ttl: 75 },
  });
  await uncounted();
  const longStub = ns.get(ns.idFromString(long.id));
  const hl = await join(long.id, 'user_host', '長時間');
  const lobbyExpires = hl.events.find((e) => e.type === 'state').expiresAt;
  assert.ok(Math.abs(lobbyExpires - (Date.now() + 75_000)) < 5000, 'lobby: invite TTL');
  await longStub.fetch('https://room/__expiry?in=25000');
  const startedAt = Date.now();
  hl.ws.send(JSON.stringify({ type: 'start' }));
  const longPlay = await hl.wait((e) => e.type === 'state' && e.phase === 'play');
  assert.ok(longPlay.expiresAt >= startedAt + 600_000, 'covers the whole game');
  assert.ok(longPlay.expiresAt <= Date.now() + 600_000 + 3 * 60_000, 'bounded');
  assert.equal(
    (await (await longStub.fetch('https://room/__peek')).json()).expires,
    longPlay.expiresAt,
  );
  await longStub.fetch('https://room/__time');
  const longEnd = await hl.wait((e) => e.phase === 'ended');
  assert.equal(longEnd.reason, 'time');
  // Other modes: a bounded allowance (30 min to 2 h, one card timeout per card).
  const allLong = await room();
  await uncounted();
  const ha = await join(allLong.id, 'user_host', '全部');
  const allStart = Date.now();
  ha.ws.send(JSON.stringify({ type: 'start' }));
  const allPlay = await ha.wait((e) => e.type === 'state' && e.phase === 'play');
  assert.ok(allPlay.expiresAt >= allStart + 30 * 60_000);
  assert.ok(allPlay.expiresAt <= Date.now() + 2 * 60 * 60_000 + 3 * 60_000);
  // Everyone leaves mid-game: after two unread cards in a row reading pauses (no cycling in an
  // empty room); a player coming back resumes it.
  const allStub = ns.get(ns.idFromString(allLong.id));
  const peek = async () => (await allStub.fetch('https://room/__peek')).json();
  const until = async (fn) => {
    const end = Date.now() + 7000;
    for (let v; Date.now() < end; await new Promise((r) => setTimeout(r, 30)))
      if (fn((v = await peek()))) return v;
    throw new Error('room state: ' + JSON.stringify(await peek()));
  };
  ha.ws.close(1000);
  await until((v) => v.reading && v.round === 1);
  await allStub.fetch('https://room/__cardTimeout');
  await until((v) => v.reading && v.round === 2);
  await allStub.fetch('https://room/__cardTimeout');
  const paused = await until((v) => v.paused);
  assert.equal(paused.reading, false);
  await new Promise((r) => setTimeout(r, 2000));
  assert.deepEqual(await peek(), paused, 'no card is read while paused');
  // Reading resumed after a long pause: the expiry slides to at least 10 minutes ahead.
  await allStub.fetch('https://room/__expiry?in=60000');
  const resumedAt = Date.now();
  const haBack = await json(`/api/rooms/${allLong.id}/resume`, {
    method: 'POST',
    user: null,
    data: { playerId: ha.id, resume: ha.resume },
  });
  const haWs = await api(`/api/rooms/${allLong.id}/ws?ticket=${haBack.ticket}`, {
    user: null,
    headers: { Upgrade: 'websocket' },
  });
  const ha2 = monitor(haWs.webSocket);
  const unpauseState = await ha2.wait((e) => e.type === 'state');
  assert.ok(unpauseState.expiresAt >= resumedAt + 10 * 60_000 - 1000, 'unpause extends the expiry');
  assert.ok(unpauseState.expiresAt <= Date.now() + 10 * 60_000);
  const unpaused = await ha2.wait((e) => e.type === 'state' && e.round === 3 && e.prompt);
  assert.equal(unpaused.paused, false);
  ha2.ws.send(JSON.stringify({ type: 'end' }));
  await ha2.wait((e) => e.phase === 'ended');
  const end = await room(),
    he = await join(end.id, 'user_host', '終了');
  he.ws.send(JSON.stringify({ type: 'end' }));
  // Ended by the host before any card was read: reason 'cancelled' (no ranking).
  await he.wait((e) => e.phase === 'ended' && e.reason === 'cancelled' && e.cancelled === true);
  const cancelledFinal = await gone(end.id, he);
  assert.deepEqual(
    [cancelledFinal.reason, cancelledFinal.cancelled, cancelledFinal.notStarted],
    ['cancelled', true, true],
  );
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
    message: 'お手つき。次の読み札まで札はとれません',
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
    message: 'お手つき中です。次の読み札まで待ってください',
    lockedOut: true,
  });
  // A take slides the expiry to at least 10 minutes ahead (a slow game does not expire).
  const rrStub = ns.get(ns.idFromString(rr.id));
  await rrStub.fetch('https://room/__expiry?in=60000');
  const takenAt = Date.now();
  rh.ws.send(JSON.stringify({ type: 'tap', card: kanaOf(state), round: state.round }));
  const took = await rh.wait(
    (e) => e.type === 'state' && e.players.find((p) => p.id === rh.id).score === 1,
  );
  assert.ok(took.expiresAt >= takenAt + 10 * 60_000 - 1000, 'a take extends the expiry');
  assert.ok(took.expiresAt <= Date.now() + 10 * 60_000);
  state = await rg.wait((e) => e.type === 'state' && e.round === 2 && e.prompt);
  assert.ok(state.players.every((p) => !p.lockedOut));
  assert.equal(state.lockedOut, false);
  // The sliding is capped at the end of the memorize time + 2.5 h: 3 minutes left here.
  const { cap } = await (
    await rrStub.fetch(`https://room/__deadline?ago=${150 * 60_000 - 3 * 60_000}`)
  ).json();
  await rrStub.fetch('https://room/__expiry?in=60000');
  // Everyone connected misses: the card stays on the board and the next one is read.
  for (const m of [rh, rg])
    m.ws.send(JSON.stringify({ type: 'tap', card: wrong(state), round: state.round }));
  const skipped = await rg.wait((e) => e.type === 'state' && e.round === 3 && e.prompt);
  assert.equal(skipped.taken.length, 1);
  assert.deepEqual(
    { ...skipped.lastSkip, at: typeof skipped.lastSkip.at },
    { card: kanaOf(state), round: 2, reason: 'allLocked', at: 'number' },
  );
  // Only one card is left, so the skipped card may (and must) be read again.
  assert.equal(kanaOf(skipped), kanaOf(state));
  assert.ok(skipped.cardTimeoutAt > Date.now());
  assert.equal(skipped.expiresAt, cap, 'the cap bounds the sliding expiry');
  assert.equal((await (await rrStub.fetch('https://room/__peek')).json()).expires, cap);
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
  // Resuming after the end (offline at the time): 410 with the results snapshot.
  const late = await resume({ playerId: rh.id, resume: rh.resume });
  assert.equal(late.status, 410);
  const lateBody = await late.json();
  assert.equal(lateBody.phase, 'ended');
  assert.equal(lateBody.final.reason, 'host');
  assert.deepEqual(
    lateBody.final.players.find((p) => p.id === rh.id),
    { id: rh.id, name: '再接続', score: 1, host: true },
  );
  // Rules: fields of other modes (stale hidden inputs) are ignored and stored as defaults.
  const lax = await json('/api/rooms', {
    method: 'POST',
    data: {
      cards,
      rules: { mode: 'all', memorizeSeconds: 0, durationSeconds: 0, target: 99 },
      ttl: 60,
    },
  });
  const laxHost = await join(lax.id, 'user_host', '既定');
  assert.deepEqual(laxHost.events.find((e) => e.type === 'state').rules, {
    mode: 'all',
    memorizeSeconds: 0,
    durationSeconds: 300,
    target: 3,
  });
  laxHost.ws.send(JSON.stringify({ type: 'end' }));
  await laxHost.wait((e) => e.phase === 'ended');
  ok();
  // Stalls: a disconnect that leaves only locked players, and the per-card timeout, both skip
  // the card (lastSkip) and the skipped card is not read again next.
  const four = [
    ...cards,
    { kana: 'う', text: 'うみのおと', image },
    { kana: 'え', text: 'えのぐばこ', image },
  ];
  const sk = await json('/api/rooms', {
    method: 'POST',
    data: {
      cards: four,
      rules: { mode: 'all', memorizeSeconds: 0, durationSeconds: 10, target: 1 },
      ttl: 120,
    },
  });
  const sh = await join(sk.id, 'user_host', '主催'),
    s1 = await join(sk.id, null, 'ひとり'),
    s2 = await join(sk.id, null, 'ふたり');
  sh.ws.send(JSON.stringify({ type: 'start' }));
  const textToKana = (t) => four.find((c) => c.text === t).kana;
  let st = await sh.wait((e) => e.phase === 'play' && e.prompt);
  const miss1 = four.find((c) => c.text !== st.prompt.text).kana;
  for (const m of [sh, s1])
    m.ws.send(JSON.stringify({ type: 'tap', card: miss1, round: st.round }));
  await sh.wait((e) => e.type === 'state' && e.players.filter((p) => p.lockedOut).length === 2);
  s2.ws.close();
  const afterDrop = await sh.wait((e) => e.type === 'state' && e.lastSkip?.round === st.round);
  assert.equal(afterDrop.lastSkip.reason, 'allLocked');
  assert.equal(afterDrop.lastSkip.card, textToKana(st.prompt.text));
  assert.equal(afterDrop.taken.length, 0);
  let next = await sh.wait((e) => e.type === 'state' && e.round === st.round + 1 && e.prompt);
  assert.notEqual(textToKana(next.prompt.text), afterDrop.lastSkip.card);
  assert.ok(next.players.every((p) => !p.lockedOut));
  await ns.get(ns.idFromString(sk.id)).fetch('https://room/__cardTimeout');
  const timedOut = await sh.wait((e) => e.type === 'state' && e.lastSkip?.round === next.round);
  assert.equal(timedOut.lastSkip.reason, 'timeout');
  assert.equal(timedOut.lastSkip.card, textToKana(next.prompt.text));
  assert.equal(timedOut.prompt, null);
  assert.equal(timedOut.cardTimeoutAt, 0);
  const third = await sh.wait((e) => e.type === 'state' && e.round === next.round + 1 && e.prompt);
  assert.notEqual(textToKana(third.prompt.text), timedOut.lastSkip.card);
  sh.ws.send(JSON.stringify({ type: 'end' }));
  await s1.wait((e) => e.phase === 'ended');
  await gone(sk.id);
  // A client that vanished without a close (no frames, no pings for IDLE_MS) is found by the
  // periodic alarm: marked 切断, its socket closed, and the all-locked card moves on.
  const idle = await json('/api/rooms', {
    method: 'POST',
    data: {
      cards: four,
      rules: { mode: 'all', memorizeSeconds: 0, durationSeconds: 10, target: 1 },
      ttl: 120,
    },
  });
  const ih = await join(idle.id, 'user_host', '主催'),
    iq = await join(idle.id, null, 'きえる');
  ih.ws.send(JSON.stringify({ type: 'start' }));
  const ip = await ih.wait((e) => e.phase === 'play' && e.prompt);
  // While a game runs and someone is connected, an alarm comes at least every SWEEP_MS.
  const sweepAlarm = (await inspect(idle.id)).alarm;
  assert.ok(sweepAlarm <= Date.now() + 15_000, 'sweep alarm within 15 s');
  ih.ws.send(
    JSON.stringify({
      type: 'tap',
      card: four.find((c) => c.text !== ip.prompt.text).kana,
      round: ip.round,
    }),
  );
  await ih.wait((e) => e.type === 'miss');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!ih.events.some((e) => e.lastSkip), 'the silent guest still counts as connected');
  // The host only sends heartbeat pings (answered by the auto-response, no message handler):
  // its last message is backdated too, but the auto-response timestamp keeps it connected.
  ih.ws.send('{"type":"ping"}');
  await ih.wait((e) => e.type === 'pong');
  await ns
    .get(ns.idFromString(idle.id))
    .fetch(`https://room/__idle?player=${ih.id}&player=${iq.id}`);
  const swept = await ih.wait((e) => e.type === 'state' && e.lastSkip?.round === ip.round);
  assert.equal(swept.lastSkip.reason, 'allLocked');
  assert.equal(swept.players.find((p) => p.id === iq.id).connected, false);
  assert.equal(swept.players.find((p) => p.id === ih.id).connected, true);
  // The silent guest can still come back with its token.
  const iback = await json(`/api/rooms/${idle.id}/resume`, {
    method: 'POST',
    user: null,
    data: { playerId: iq.id, resume: iq.resume },
  });
  assert.ok(iback.ticket);
  ih.ws.send(JSON.stringify({ type: 'end' }));
  await ih.wait((e) => e.phase === 'ended');
  await gone(idle.id, ih);
  // No sweep in the lobby (hidden tabs ping only once a minute; nothing waits on anyone there).
  // A lobby that expires before any card is read ends with notStarted (no ranking).
  const quiet = await room();
  const qh = await join(quiet.id, 'user_host', '主催'),
    qg = await join(quiet.id, null, 'ねむる');
  const quietSeen = qh.events.length;
  await ns.get(ns.idFromString(quiet.id)).fetch(`https://room/__idle?player=${qg.id}`);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await json(`/api/rooms/${quiet.id}/status`, { user: null })).phase, 'lobby');
  assert.ok(
    !qh.events
      .slice(quietSeen)
      .some(
        (e) => e.type === 'state' && e.players.find((p) => p.id === qg.id)?.connected === false,
      ),
  );
  await ns.get(ns.idFromString(quiet.id)).fetch('https://room/__expiry');
  const expired = await qh.wait((e) => e.phase === 'ended');
  assert.deepEqual(
    [expired.reason, expired.cancelled, expired.notStarted],
    ['expired', false, true],
  );
  const quietFinal = await gone(quiet.id, qg);
  assert.deepEqual([quietFinal.cancelled, quietFinal.notStarted], [false, true]);
  // A guest whose socket is down when the host starts keeps the seat and can resume.
  const seat = await room();
  assert.deepEqual(await json(`/api/rooms/${seat.id}/status`, { user: null }), { phase: 'lobby' });
  const seatHost = await join(seat.id, 'user_host', '主催'),
    seatGuest = await join(seat.id, null, 'おくれて');
  // A join that never opened a socket is a phantom seat: dropped at the start.
  const phantom = await json(`/api/rooms/${seat.id}/join`, {
    method: 'POST',
    user: null,
    data: { name: 'まぼろし' },
  });
  // Heartbeat pings are answered (auto-response, no wake-up needed).
  seatHost.ws.send('{"type":"ping"}');
  await seatHost.wait((e) => e.type === 'pong');
  seatGuest.ws.close();
  await seatHost.wait(
    (e) => e.type === 'state' && e.players.find((p) => p.id === seatGuest.id)?.connected === false,
  );
  seatHost.ws.send(JSON.stringify({ type: 'start' }));
  const started = await seatHost.wait((e) => e.phase === 'play');
  assert.equal(started.players.find((p) => p.id === seatGuest.id)?.connected, false);
  assert.equal(
    started.players.find((p) => p.id === phantom.playerId),
    undefined,
  );
  assert.deepEqual(await json(`/api/rooms/${seat.id}/status`, { user: null }), { phase: 'play' });
  const seatBack = await json(`/api/rooms/${seat.id}/resume`, {
    method: 'POST',
    user: null,
    data: { playerId: seatGuest.id, resume: seatGuest.resume },
  });
  const seatWs = await api(`/api/rooms/${seat.id}/ws?ticket=${seatBack.ticket}`, {
    user: null,
    headers: { Upgrade: 'websocket' },
  });
  assert.equal(seatWs.status, 101);
  const seatAgain = monitor(seatWs.webSocket);
  const rejoined = await seatAgain.wait((e) => e.type === 'state');
  assert.equal(rejoined.players.find((p) => p.id === seatGuest.id).connected, true);
  // A seat that no longer exists after the start, and new joins: "already started" (409).
  for (const res of [
    await api(`/api/rooms/${seat.id}/resume`, {
      method: 'POST',
      user: null,
      data: { playerId: 'gone', resume: 'a'.repeat(64) },
    }),
    await api(`/api/rooms/${seat.id}/join`, { method: 'POST', user: null, data: { name: '後' } }),
  ]) {
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'この対戦はすでに始まっています');
  }
  seatHost.ws.send(JSON.stringify({ type: 'end' }));
  await seatAgain.wait((e) => e.phase === 'ended');
  await gone(seat.id);
  // Status of a finished room (deleted) and of an ID this namespace never issued.
  assert.equal((await api(`/api/rooms/${seat.id}/status`, { user: null })).status, 410);
  assert.equal((await api(`/api/rooms/${'0'.repeat(64)}/status`, { user: null })).status, 404);
  ok();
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
  // IPv6 counts by /64: rotating addresses inside one allocation does not reset the limit.
  const v6 = [];
  for (let i = 1; i <= 12; i++)
    v6.push(
      (
        await reg(
          { ...valid, email: `v6-${i}@example.com` },
          { 'CF-Connecting-IP': `2001:db8:5:5::${i.toString(16)}` },
        )
      ).status,
    );
  assert.deepEqual(v6, [201, 201, 201, 201, 201, ...Array(7).fill(429)]);
  assert.equal(
    (
      await reg(
        { ...valid, email: 'v6-other@example.com' },
        { 'CF-Connecting-IP': '2001:db8:5:6::1' },
      )
    ).status,
    201,
  );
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
  // Names: NFKC, no bidi/zero-width/control characters, at most two combining marks, unique.
  const names = await room();
  const nameHost = await join(names.id, 'user_host', '主催');
  const joinName = (name, headers) =>
    api(`/api/rooms/${names.id}/join`, { method: 'POST', user: null, data: { name }, headers });
  const nameOf = async (name) => {
    const r = await joinName(name);
    assert.equal(r.status, 200, name);
    const { playerId } = await r.json();
    const s = await nameHost.wait(
      (e) => e.type === 'state' && e.players.some((p) => p.id === playerId),
    );
    return s.players.find((p) => p.id === playerId).name;
  };
  assert.equal(await nameOf('\u202Eいえう\u202C\u200B'), 'いえう');
  assert.equal(await nameOf('z' + '\u0301'.repeat(30) + 'a'), 'z\u0301\u0301a'.normalize('NFKC'));
  assert.equal(await nameOf('\uFF21\uFF22\n\uFF76\uFF85\t \u3000x'), 'ABカナ x');
  assert.equal(await nameOf('ゲスト'), 'ゲスト');
  assert.equal(await nameOf('ゲスト'), 'ゲスト (2)');
  assert.equal(await nameOf(' ゲスト '), 'ゲスト (3)');
  assert.equal(await nameOf('主催'), '主催 (2)');
  for (const [bad, error] of [
    ['\u202E\u200B\u2066', '名前を入力してください'],
    ['\u0301\u0301', '名前を入力してください'],
    ['あ'.repeat(21), '名前は1〜20文字です'],
    [42, '名前は1〜20文字です'],
  ]) {
    const r = await joinName(bad);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, error);
  }
  nameHost.ws.send(JSON.stringify({ type: 'end' }));
  await nameHost.wait((e) => e.phase === 'ended');
  // (A fresh room: the one above is nearly full.)
  const emojiRoom = await room();
  const emojiHost = await join(emojiRoom.id, 'user_host', '主催');
  const emojiJoin = (name) =>
    api(`/api/rooms/${emojiRoom.id}/join`, { method: 'POST', user: null, data: { name } });
  const emojiName = async (name, age = true) => {
    // Joins that never connect expire after 15 s; age them so the room never fills up.
    if (age) await ns.get(ns.idFromString(emojiRoom.id)).fetch('https://room/__age?ms=16000');
    const r = await emojiJoin(name);
    assert.equal(r.status, 200, name);
    const { playerId } = await r.json();
    const st = await emojiHost.wait(
      (e) => e.type === 'state' && e.players.some((p) => p.id === playerId),
    );
    return st.players.find((p) => p.id === playerId).name;
  };
  // Emoji sequences survive (ZWJ between pictographs, VS16, subdivision-flag tags); bidi and
  // zero-width characters elsewhere are still removed.
  for (const emoji of [
    '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
    '\u{1F3F4}\u200D\u2620\uFE0F',
    '\u2764\uFE0F\u200D\u{1F525}',
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
    '\u{1F44B}\u{1F3FD}',
  ])
    assert.equal(await emojiName('たろう' + emoji), 'たろう' + emoji);
  assert.equal(await emojiName('\u202Eは\u200Dな\u{E0067}\u2066'), 'はな');
  assert.equal(await emojiName('a\u309B'), 'a');
  // 20 flag graphemes (2 code points each) are allowed, and numbering never splits one.
  const jp = '\u{1F1EF}\u{1F1F5}';
  assert.equal(await emojiName(jp.repeat(20)), jp.repeat(20));
  assert.equal(await emojiName(jp.repeat(20), false), jp.repeat(16) + ' (2)');
  // A ZWJ chain is one grapheme however long: each keeps at most 10 code points (whole parts),
  // and a name keeps at most 60 code points in total.
  const man = '\u{1F468}';
  assert.equal(await emojiName(Array(33).fill(man).join('‍')), Array(5).fill(man).join('‍'));
  const family = '\u{1F468}‍\u{1F469}‍\u{1F467}';
  assert.equal(await emojiName(family.repeat(12)), family.repeat(12));
  const tooLong = await emojiJoin(family.repeat(13));
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).error, '名前が長すぎます。短くしてください');
  assert.equal(await emojiName('1️⃣ばん'), '1️⃣ばん');
  // Lone marks, and blank-looking letters (Hangul fillers, braille blank, default ignorables).
  for (const lone of ['゛', '゜', '¨', ' ゛゜ ', '゙', 'ㅤ', 'ᅟᅠ', '⠀', 'ﾠ', '­͏᠎', '️︎'])
    assert.equal((await emojiJoin(lone)).status, 400, JSON.stringify(lone));
  assert.equal(await emojiName('なㅤま⠀え­'), 'なまえ');
  assert.equal((await emojiJoin(jp.repeat(21))).status, 400);
  // Crowns mark the host: a guest cannot put one in a name (anywhere, with any VS16/skin tone).
  assert.equal(await emojiName('♛しゅさい'), 'しゅさい');
  assert.equal(await emojiName('\u{1F451}\uFE0Fおう♔さま♚♕'), 'おうさま');
  assert.equal(await emojiName('ゆう\u{1F451}\u{1F3FD}'), 'ゆう');
  assert.equal((await emojiJoin('♛ \u{1F451}')).status, 400);
  emojiHost.ws.send(JSON.stringify({ type: 'end' }));
  await emojiHost.wait((e) => e.phase === 'ended');
  ok();
  // Kick: host only, never the host; the seat and score go, the socket closes, resume is 403.
  const kr = await room();
  const kh = await join(kr.id, 'user_host', '主催'),
    k1 = await join(kr.id, null, 'あばれる'),
    k2 = await join(kr.id, null, 'のこる');
  k1.ws.send(JSON.stringify({ type: 'kick', playerId: k2.id }));
  await k1.wait((e) => e.type === 'error' && e.message === '主催者のみ退出させられます');
  kh.ws.send(JSON.stringify({ type: 'kick', playerId: kh.id }));
  await kh.wait((e) => e.type === 'error' && e.message === 'この参加者は退出させられません');
  const beforeKick = kh.events.length;
  kh.ws.send(JSON.stringify({ type: 'kick', playerId: k1.id }));
  await k1.wait((e) => e.type === 'kicked' && e.message === '主催者によって退出になりました');
  const afterKick = await kh.wait(
    (e) =>
      kh.events.indexOf(e) >= beforeKick &&
      e.type === 'state' &&
      !e.players.some((p) => p.id === k1.id),
  );
  assert.deepEqual(afterKick.players.map((p) => p.name).sort(), ['のこる', '主催'].sort());
  const kickedResume = await api(`/api/rooms/${kr.id}/resume`, {
    method: 'POST',
    user: null,
    data: { playerId: k1.id, resume: k1.resume },
  });
  assert.equal(kickedResume.status, 403);
  assert.equal((await kickedResume.json()).error, '主催者によって退出になりました');
  // Also during play: the kicked player's score row disappears.
  kh.ws.send(JSON.stringify({ type: 'start' }));
  const kp = await kh.wait((e) => e.phase === 'play' && e.prompt);
  k2.ws.send(
    JSON.stringify({
      type: 'tap',
      card: cards.find((c) => c.text === kp.prompt.text).kana,
      round: kp.round,
    }),
  );
  await kh.wait((e) => e.type === 'state' && e.players.find((p) => p.id === k2.id)?.score === 1);
  kh.ws.send(JSON.stringify({ type: 'kick', playerId: k2.id }));
  await k2.wait((e) => e.type === 'kicked');
  const kplay = await kh.wait(
    (e) => e.type === 'state' && e.phase === 'play' && e.players.length === 1,
  );
  assert.equal(kplay.players[0].id, kh.id);
  assert.equal(
    (
      await api(`/api/rooms/${kr.id}/resume`, {
        method: 'POST',
        user: null,
        data: { playerId: k2.id, resume: k2.resume },
      })
    ).status,
    403,
  );
  kh.ws.send(JSON.stringify({ type: 'end' }));
  await kh.wait((e) => e.phase === 'ended');
  ok();
  // A kick bans for the room's lifetime: always the signed-in account, and the address unless it
  // is the host's. An address shared with a seat that joined earlier and is connected now is only
  // restricted (no new seats; seated players stay and can resume); a second kick there bans it.
  // The kicked person's own later seats and never-connected seats shield nothing. IPv6 bans and
  // join limits use the /64 prefix.
  const NETWORK =
    'この通信環境からはこの対戦に参加できません。主催者に新しい対戦を作ってもらってください';
  const KICKED = '主催者によって退出になりました';
  const banRoom = async (hostIp = '203.0.113.200') => {
    const r = await room();
    // Keep these extra rooms out of the per-user creation limit that later tests rely on.
    await db
      .prepare(
        'UPDATE set_request_hits SET at = 0 WHERE rowid = (SELECT MAX(rowid) FROM set_request_hits)',
      )
      .run();
    const stub = () => ns.get(ns.idFromString(r.id));
    const joinFrom = async (ip, name, user = null) => {
      await stub().fetch('https://room/__age?ms=16000');
      const res = await api(`/api/rooms/${r.id}/join`, {
        method: 'POST',
        user,
        data: { name },
        headers: { 'CF-Connecting-IP': ip },
      });
      return { status: res.status, body: await res.json() };
    };
    const connectAs = async (t) => {
      const res = await api(`/api/rooms/${r.id}/ws?ticket=${t.ticket}`, {
        user: null,
        headers: { Upgrade: 'websocket' },
      });
      const m = monitor(res.webSocket);
      m.id = t.playerId;
      m.resume = t.resume;
      await m.wait((e) => e.type === 'state');
      return m;
    };
    const seated = async (ip, name, user = null) => {
      const j = await joinFrom(ip, name, user);
      assert.equal(j.status, 200, `${ip} ${name}: ${JSON.stringify(j.body)}`);
      return connectAs(j.body);
    };
    const host = await seated(hostIp, '主催', 'user_host');
    const kick = async (m) => {
      const mark = host.events.length;
      host.ws.send(JSON.stringify({ type: 'kick', playerId: m.id }));
      if (m.ws) await m.wait((e) => e.type === 'kicked');
      await host.wait(
        (e) =>
          host.events.indexOf(e) >= mark &&
          e.type === 'state' &&
          !e.players.some((p) => p.id === m.id),
      );
    };
    const expectJoin = async (ip, user, status, error) => {
      const again = await joinFrom(ip, 'もういちど', user);
      assert.equal(again.status, status, `${ip} ${user}: ${JSON.stringify(again.body)}`);
      if (error) assert.equal(again.body.error, error);
    };
    const bans = async () => (await stub().fetch('https://room/__bans')).json();
    const end = async () => {
      host.ws.send(JSON.stringify({ type: 'end' }));
      await host.wait((e) => e.phase === 'ended');
    };
    return { id: r.id, host, joinFrom, connectAs, seated, kick, expectJoin, bans, end };
  };
  const b1 = await banRoom();
  // Own address, connected: the address is banned; others there get the network message.
  await b1.kick(await b1.seated('203.0.113.201', 'あらし'));
  await b1.expectJoin('203.0.113.201', null, 403, NETWORK);
  // Signed in: the account is banned anywhere ("removed"), and its own address too.
  await b1.kick(await b1.seated('203.0.113.202', 'ログイン', 'user_other'));
  await b1.expectJoin('203.0.113.203', 'user_other', 403, KICKED);
  await b1.expectJoin('203.0.113.202', null, 403, NETWORK);
  // A seat that never opened a socket: its address is banned as well.
  const ghost = await b1.joinFrom('203.0.113.205', 'まぼろし');
  await b1.kick({ id: ghost.body.playerId });
  await b1.expectJoin('203.0.113.205', null, 403, NETWORK);
  // IPv6: the whole /64 is banned; another /64 is not.
  await b1.kick(await b1.seated('2001:db8:1:2:aaaa::1', 'ろくばん'));
  await b1.expectJoin('2001:db8:1:2:bbbb::2', null, 403, NETWORK);
  await b1.expectJoin('2001:0db8:0001:0002:0:0:0:3', null, 403, NETWORK);
  await b1.expectJoin('2001:db8:1:3::1', null, 200);
  await b1.expectJoin('203.0.113.204', null, 200);
  // The host on any address is never banned (409: already connected, not 403).
  assert.equal((await b1.joinFrom('203.0.113.201', '主催', 'user_host')).status, 409);
  // Same address as the host: never banned or restricted; the host is told why.
  const bansBefore = await b1.bans();
  let mark = b1.host.events.length;
  await b1.kick(await b1.seated('203.0.113.200', 'おなじWi-Fi'));
  const guestNotice = await b1.host.wait(
    (e) => b1.host.events.indexOf(e) >= mark && e.type === 'notice',
  );
  assert.match(guestNotice.message, /^主催者と同じ通信環境/);
  await b1.expectJoin('203.0.113.200', null, 200);
  // Signed in on the host's network: only the account is banned.
  mark = b1.host.events.length;
  await b1.kick(await b1.seated('203.0.113.200', 'ログイン2', 'user_limit'));
  const accountNotice = await b1.host.wait(
    (e) => b1.host.events.indexOf(e) >= mark && e.type === 'notice',
  );
  assert.match(accountNotice.message, /アカウントだけを止めました/);
  await b1.expectJoin('203.0.113.207', 'user_limit', 403, KICKED);
  await b1.expectJoin('203.0.113.200', null, 200);
  assert.deepEqual(await b1.bans(), bansBefore);
  // A kick from another network sends the host no notice.
  mark = b1.host.events.length;
  await b1.kick(await b1.seated('203.0.113.208', 'よそ'));
  assert.ok(!b1.host.events.slice(mark).some((e) => e.type === 'notice'));
  await b1.end();
  ok();
  // Shared with a player seated earlier (classroom): new joins from there are refused, the
  // seated player keeps playing and can resume; a second kick there bans the address.
  const cls = await banRoom();
  const student = await cls.seated('203.0.113.220', 'せいと');
  await cls.kick(await cls.seated('203.0.113.220', 'あらし'));
  await cls.expectJoin('203.0.113.220', null, 403, NETWORK);
  assert.deepEqual(await cls.bans(), { banned: 0, restricted: 1 });
  const stillSeated = cls.host.events.findLast((e) => e.type === 'state');
  assert.equal(stillSeated.players.find((p) => p.id === student.id).connected, true);
  student.ws.close(1000);
  const studentBack = await api(`/api/rooms/${cls.id}/resume`, {
    method: 'POST',
    user: null,
    data: { playerId: student.id, resume: student.resume },
    headers: { 'CF-Connecting-IP': '203.0.113.220' },
  });
  assert.equal(studentBack.status, 200);
  assert.ok(await cls.connectAs(await studentBack.json()));
  // The host signs in from that address: still the host (409, not 403).
  assert.equal((await cls.joinFrom('203.0.113.220', '主催', 'user_host')).status, 409);
  // Two more seats on another shared address before any kick: the second shared kick bans it.
  await cls.seated('203.0.113.222', 'せいと2');
  const x = await cls.seated('203.0.113.222', 'ひとりめ');
  const y = await cls.seated('203.0.113.222', 'ふたりめ');
  await cls.kick(x);
  assert.deepEqual(await cls.bans(), { banned: 0, restricted: 2 });
  await cls.kick(y);
  assert.deepEqual(await cls.bans(), { banned: 1, restricted: 2 });
  await cls.expectJoin('203.0.113.222', null, 403, NETWORK);
  await cls.end();
  ok();
  // Seats that cannot shield an address (one room, one address per case).
  const tr = await banRoom();
  // A troll holding two seats from one address: kicking either first leaves no way back.
  for (const [ip, first] of [
    ['198.51.100.50', 0],
    ['198.51.100.54', 1],
  ]) {
    const seats = [await tr.seated(ip, 'あらしA'), await tr.seated(ip, 'あらしB')];
    await tr.kick(seats[first]);
    await tr.expectJoin(ip, null, 403, NETWORK);
    await tr.kick(seats[1 - first]);
    await tr.expectJoin(ip, null, 403, NETWORK);
  }
  // Kicking A first bans outright; kicking B first restricts (A shields), then A bans.
  assert.deepEqual(await tr.bans(), { banned: 2, restricted: 1 });
  // A connected seat plus a bare join (never connected) from the same address: no shield.
  const connected = await tr.seated('198.51.100.51', 'つないだ');
  assert.equal((await tr.joinFrom('198.51.100.51', 'つながない')).status, 200);
  await tr.kick(connected);
  await tr.expectJoin('198.51.100.51', null, 403, NETWORK);
  // A bystander who joined after the kicked person, then leaves: still no way back.
  const troll = await tr.seated('198.51.100.52', 'あらし');
  const friend = await tr.seated('198.51.100.52', 'ともだち');
  await tr.kick(troll);
  friend.ws.close(1000);
  await tr.expectJoin('198.51.100.52', null, 403, NETWORK);
  // A bystander seated before the kicked person, then leaves: the address stays restricted.
  const early = await tr.seated('198.51.100.53', 'さきに');
  await tr.kick(await tr.seated('198.51.100.53', 'あらし2'));
  early.ws.close(1000);
  await tr.expectJoin('198.51.100.53', null, 403, NETWORK);
  assert.deepEqual(await tr.bans(), { banned: 4, restricted: 2 });
  await tr.end();
  ok();
  // The per-IP join limit also counts an IPv6 /64 as one client.
  const v6Room = await room();
  const v6Join = (ip) =>
    api(`/api/rooms/${v6Room.id}/join`, {
      method: 'POST',
      user: null,
      data: { name: '' },
      headers: { 'CF-Connecting-IP': ip },
    });
  for (let i = 0; i < 20; i++)
    assert.equal((await v6Join(`2001:db8:9:9:${(i + 1).toString(16)}::1`)).status, 400);
  assert.equal((await v6Join('2001:db8:9:9:ffff::1')).status, 429);
  assert.equal((await v6Join('2001:db8:9:a::1')).status, 400);
  ok();
  // A dead host socket (no frame for IDLE_MS) in the lobby: the host can join again without
  // the resume token and gets the host seat back; the dead socket is closed.
  const dh = await room();
  const deadHost = await join(dh.id, 'user_host', '主催');
  const stillThere = await join(dh.id, null, 'まつ');
  const busy = await api(`/api/rooms/${dh.id}/join`, {
    method: 'POST',
    data: { name: '主催' },
  });
  assert.equal(busy.status, 409);
  await ns.get(ns.idFromString(dh.id)).fetch(`https://room/__idle?player=${deadHost.id}`);
  const rehost = await json(`/api/rooms/${dh.id}/join`, {
    method: 'POST',
    data: { name: '主催' },
  });
  assert.equal(rehost.playerId, deadHost.id);
  const rehostWs = await api(`/api/rooms/${dh.id}/ws?ticket=${rehost.ticket}`, {
    user: null,
    headers: { Upgrade: 'websocket' },
  });
  assert.equal(rehostWs.status, 101);
  const hostAgain = monitor(rehostWs.webSocket);
  const hostBack = await hostAgain.wait((e) => e.type === 'state');
  assert.equal(hostBack.players.find((p) => p.id === deadHost.id).host, true);
  assert.equal(hostBack.players.find((p) => p.id === stillThere.id).connected, true);
  hostAgain.ws.send(JSON.stringify({ type: 'end' }));
  await hostAgain.wait((e) => e.phase === 'ended');
  ok();
  // Seats: joins that never opened a socket expire after 15 s, and one seat stays for the host.
  const full = await room();
  const pending = [];
  for (let i = 0; i < 11; i++)
    pending.push(
      await json(`/api/rooms/${full.id}/join`, {
        method: 'POST',
        user: null,
        data: { name: 'まち' + i },
      }),
    );
  const twelfth = await api(`/api/rooms/${full.id}/join`, {
    method: 'POST',
    user: null,
    data: { name: 'じゅうに' },
  });
  assert.equal(twelfth.status, 409);
  assert.equal((await twelfth.json()).error, '参加者は12人までです');
  const fullHost = await join(full.id, 'user_host', '主催');
  assert.equal(fullHost.events.find((e) => e.type === 'state').players.length, 12);
  await ns.get(ns.idFromString(full.id)).fetch('https://room/__age?ms=16000');
  const freed = await join(full.id, null, 'あとから');
  const freedState = await freed.wait((e) => e.type === 'state');
  assert.deepEqual(freedState.players.map((p) => p.name).sort(), ['あとから', '主催'].sort());
  fullHost.ws.send(JSON.stringify({ type: 'end' }));
  await fullHost.wait((e) => e.phase === 'ended');
  ok();
  // Per-IP limit on joining (20 a minute), counted before the body is read.
  const ipRoom = await room();
  const sameIp = { 'CF-Connecting-IP': '198.51.100.20' };
  const joinIp = (headers, name = 'たくさん') =>
    api(`/api/rooms/${ipRoom.id}/join`, {
      method: 'POST',
      user: null,
      data: { name },
      headers,
    });
  for (let i = 0; i < 20; i++) assert.equal((await joinIp({ ...sameIp }, '')).status, 400);
  const ipLimited = await joinIp({ ...sameIp });
  assert.equal(ipLimited.status, 429);
  assert.ok(Number(ipLimited.headers.get('Retry-After')) >= 1);
  assert.match((await ipLimited.json()).error, /^参加の操作が多すぎます。/);
  assert.equal((await joinIp({ 'CF-Connecting-IP': '198.51.100.21' })).status, 200);
  // Rejected requests write nothing (no D1 write amplification).
  const hitRows = async () =>
    (await db.prepare('SELECT COUNT(*) AS n FROM set_request_hits').first()).n;
  const rowsAtLimit = await hitRows();
  for (let i = 0; i < 5; i++) assert.equal((await joinIp({ ...sameIp })).status, 429);
  assert.equal(await hitRows(), rowsAtLimit);
  ok();
  // Per-user limits on writes: rooms 20 / 10 min, uploads 200 / 10 min, VOICEVOX 120 / 10 min,
  // deck saves 60 / 10 min.
  for (const [path, max, message] of [
    ['/api/decks', 60, 'かるたの保存が多すぎます'],
    ['/api/rooms', 20, '対戦の作成が多すぎます'],
    ['/api/upload/image', 200, 'アップロードが多すぎます'],
    ['/api/voicevox/generate', 120, '音声の生成が多すぎます'],
  ]) {
    const firstHit = Date.now();
    for (let i = 0; i < max; i++) {
      const r = await api(path, { method: 'POST', user: 'user_limit', raw: '{', headers: {} });
      assert.notEqual(r.status, 429, `${path} #${i + 1}`);
    }
    const rowsFull = await hitRows();
    const limited = await api(path, { method: 'POST', user: 'user_limit', raw: '{' });
    assert.equal(limited.status, 429, path);
    // Retry-After: when the oldest hit in the window (the first request) leaves it.
    const wait = Number(limited.headers.get('Retry-After'));
    const left = 600 - (Date.now() - firstHit) / 1000;
    assert.ok(wait <= 600 && wait >= Math.floor(left) - 1, `Retry-After ${wait} vs ${left}`);
    assert.equal((await api(path, { method: 'POST', user: 'user_limit', raw: '{' })).status, 429);
    assert.equal(await hitRows(), rowsFull, 'rejected requests are not recorded');
    assert.ok((await limited.json()).error.startsWith(message + '。'));
    // Another user is not affected.
    assert.notEqual(
      (await api(path, { method: 'POST', user: 'user_other', raw: '{' })).status,
      429,
    );
  }
  ok();
  // JSON bodies that are not objects: 400, not 500.
  for (const raw of ['null', '[]', '1', '"x"'])
    for (const [path, user] of [
      // user_other: user_host is close to its room-creation limit by now.
      ['/api/rooms', 'user_other'],
      [`/api/rooms/${ipRoom.id}/join`, null],
      [`/api/rooms/${ipRoom.id}/resume`, null],
      ['/api/decks', 'user_other'],
    ]) {
      const r = await api(path, {
        method: 'POST',
        user,
        raw,
        headers: { 'Content-Type': 'application/json' },
      });
      assert.equal(r.status, 400, `${path} ${raw}`);
      assert.equal((await r.json()).error, 'リクエストの形式が正しくありません');
    }
  ok();
  console.log(
    `PASS ${checks} integration groups: real D1, R2, Clerk JWT verification, concurrent capture, all/time/target/host/expiry deletion`,
  );
} finally {
  await mf.dispose();
}
