// Reconnect flows: a guest's network drop (offline > 1 s) resumes with score, the host reloads
// mid-play and can still end the game, wrong tokens fall back to the join form, and invite URLs
// of a started or finished game show a clear state instead of the join form.
import { installClerkFixture } from './clerk-fixture.mjs';
import { existsSync } from 'node:fs';
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { setup } from './harness.mjs';
const { mf, tokens } = await setup({ joinLimit: 1000 });
let browser;
try {
  const base = (await mf.ready).origin;
  browser = await chromium.launch({
    executablePath:
      process.env.CHROMIUM_PATH ||
      (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : chromium.executablePath()),
    args: ['--no-sandbox'],
  });
  const errors = [];
  async function page(token = tokens.user_host, context) {
    const p = await (context || (await browser.newContext())).newPage();
    p.dialogs = [];
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('dialog', (d) => {
      p.dialogs.push(d.type());
      d.accept();
    });
    await installClerkFixture(p, token);
    await p.route('https://fonts.googleapis.com/**', (r) => r.abort());
    return p;
  }
  const kanaOf = {
    'あさの ひかりで きょうも げんき': 'あ',
    'いちごを みんなで いただきます': 'い',
    'うみの なみが よんでいる': 'う',
    'えがおが あつまる たのしい ひ': 'え',
    'おつきさまに おやすみなさい': 'お',
  };
  const myScore = (p, n) =>
    p.waitForFunction(
      (n) => document.querySelector('#players .me')?.textContent.includes(String(n)),
      n,
      { timeout: 15000 },
    );
  const host = await page();
  await host.goto(base);
  await host.locator('#login').click();
  await host.getByText('テスト利用者', { exact: true }).waitFor();
  await host.locator('#demo').click();
  await host.locator('#play-tab').click();
  await host.locator('#player-name').fill('主催者');
  await host.locator('#memorize').fill('0');
  await host.locator('#mode').selectOption('all');
  await host.locator('#create-room').click();
  await host.locator('#start-game').waitFor({ state: 'visible' });
  const invite = await host.locator('#invite').inputValue();
  const room = new URL(invite).searchParams.get('room');
  // Guest on a phone whose socket we can cut.
  const guestContext = await browser.newContext({ viewport: { width: 375, height: 700 } });
  const guest = await page(tokens.user_other, guestContext);
  // Forward frames by hand so a socket can be turned into a black hole (no frames, no close).
  let sockets = [];
  await guest.routeWebSocket(/\/ws\?/, (ws) => {
    sockets.push(ws);
    const server = (ws.server = ws.connectToServer());
    ws.onMessage((m) => !ws.hole && server.send(m));
    server.onMessage((m) => !ws.hole && ws.send(m));
    ws.onClose((code, reason) => server.close({ code, reason }).catch(() => {}));
    server.onClose((code, reason) => ws.close({ code, reason }).catch(() => {}));
  });
  const recovered = async (since, limit) => {
    await host.waitForFunction(
      () =>
        [...document.querySelectorAll('#players .player')].every(
          (el) => !el.textContent.includes('切断'),
        ),
      null,
      { timeout: limit },
    );
    await guest.waitForFunction(
      () => !/つなぎ直しています/.test(document.querySelector('#game-message').textContent),
      null,
      { timeout: limit },
    );
    assert.ok(Date.now() - since < limit, `recovered within ${limit} ms`);
    await myScore(guest, 1);
    await guest.locator('#game-phase').filter({ hasText: '対戦中' }).waitFor();
  };
  await guest.goto(invite);
  await guest.locator('#player-name').fill('ゲスト');
  await guest.locator('#join-room').click();
  await host.locator('#players').getByText('ゲスト', { exact: false }).waitFor();
  await host.locator('#start-game').click();
  await guest.locator('#game-phase').filter({ hasText: '対戦中' }).waitFor();
  const kana = kanaOf[await guest.locator('#prompt-text').innerText()];
  assert.ok(kana);
  await guest.getByRole('button', { name: kana + 'の札', exact: true }).click();
  await myScore(guest, 1);
  // 1. Network drop for 5 s: the token is kept, retries back off, 'online' reconnects at once.
  await guestContext.setOffline(true);
  for (const ws of sockets) await ws.close({ code: 1006 }).catch(() => ws.close());
  sockets = [];
  await guest
    .locator('#game-message')
    .filter({ hasText: '接続が切れました。つなぎ直しています…' })
    .waitFor();
  await host.waitForTimeout(5000);
  assert.ok(await guest.evaluate((id) => sessionStorage.getItem('karuta-resume:' + id), room));
  await guestContext.setOffline(false);
  const back = Date.now();
  await host.waitForFunction(() =>
    [...document.querySelectorAll('#players .player')].every(
      (el) => !el.textContent.includes('切断'),
    ),
  );
  assert.ok(Date.now() - back < 5000, "the 'online' event reconnects without waiting");
  assert.equal(sockets.length, 1, 'resumed on a new socket');
  await myScore(guest, 1);
  await guest.waitForTimeout(200);
  assert.doesNotMatch(await guest.locator('#game-message').innerText(), /つなぎ直しています/);
  assert.doesNotMatch(await guest.locator('#notice-text').innerText(), /つなぎ直しています/);
  // 1b. Offline without any close event: the 'offline' event drops the socket at once and the
  // client shows the reconnecting state; back online it resumes and shows the current state.
  await guestContext.setOffline(true);
  await guest
    .locator('#game-message')
    .filter({ hasText: '接続が切れました。つなぎ直しています…' })
    .waitFor({ timeout: 3000 });
  await guest.locator('#game.offline').waitFor();
  await host.waitForTimeout(4000);
  await guestContext.setOffline(false);
  await recovered(Date.now(), 25000);
  // 1c. A silently dead socket (frames dropped, no close, browser still "online"): the
  // heartbeat (ping every 15 s, 8 s for an answer) notices and reconnects on its own.
  sockets.forEach((ws) => (ws.hole = true));
  const holed = Date.now();
  await guest
    .locator('#game-message')
    .filter({ hasText: '接続が切れました。つなぎ直しています…' })
    .waitFor({ timeout: 25000 });
  assert.ok(Date.now() - holed <= 24000, 'heartbeat timeout within ping + pong windows');
  await recovered(holed, 30000);
  // 1d. Half-open again, and the player taps: no answer within 3 s → immediate ping → no answer
  // within 3 s more → reconnecting, well before the next heartbeat.
  await guest.locator('#board button:not(:disabled)[aria-disabled="false"]').first().waitFor();
  sockets.forEach((ws) => (ws.hole = true));
  const tappedAt = Date.now();
  await guest.locator('#board button:not(:disabled)[aria-disabled="false"]').first().click();
  await guest
    .locator('#game-message')
    .filter({ hasText: '接続が切れました。つなぎ直しています…' })
    .waitFor({ timeout: 8000 });
  assert.ok(Date.now() - tappedAt <= 8000, 'a tap without an answer is noticed within ~6 s');
  await recovered(tappedAt, 20000);
  // 1e. The server gave up on the socket (code 4001, idle sweep): resume, same seat and score.
  const before4001 = sockets.length;
  for (const ws of sockets.splice(0)) {
    await ws.close({ code: 4001, reason: '応答がありません' }).catch(() => {});
    await ws.server.close({ code: 4001 }).catch(() => {});
  }
  const closedAt = Date.now();
  await guest.waitForFunction(() => document.querySelector('#game.offline'), null, {
    timeout: 5000,
  });
  await recovered(closedAt, 10000);
  assert.equal(sockets.length, 1, 'resumed on a new socket after 4001');
  assert.ok(before4001 >= 1);
  // 2. Host reload mid-play: confirmation, then the same player (score, host role) comes back.
  await host.reload();
  assert.ok(host.dialogs.includes('beforeunload'), 'mid-game reload asks for confirmation');
  await host.locator('#game-phase').filter({ hasText: '対戦中' }).waitFor();
  await host.locator('#end-game').waitFor({ state: 'visible' });
  // 3. A wrong token for the live room: 403, the token is dropped and the join form stays.
  const other = await page(tokens.user_other);
  const playerId = JSON.parse(
    await host.evaluate((id) => sessionStorage.getItem('karuta-resume:' + id), room),
  ).playerId;
  await other.addInitScript(
    ([id, playerId]) => {
      if (!sessionStorage.getItem('seeded')) {
        sessionStorage.setItem('seeded', '1');
        sessionStorage.setItem(
          'karuta-resume:' + id,
          JSON.stringify({ playerId, resume: 'f'.repeat(64) }),
        );
      }
    },
    [room, playerId],
  );
  const rejected = other.waitForResponse((r) => r.url().endsWith('/resume'));
  await other.goto(invite);
  assert.equal((await rejected).status(), 403);
  await other.waitForFunction((id) => sessionStorage.getItem('karuta-resume:' + id) === null, room);
  assert.equal(await other.locator('#join-room').isVisible(), true);
  assert.equal(await other.locator('#end-game').isVisible(), false);
  // 4. The invite URL without a token while the game runs: "already started", no join form.
  const late = await page(tokens.user_other);
  await late.goto(invite);
  await late
    .locator('#setup-title')
    .filter({ hasText: 'この対戦はすでに始まっています' })
    .waitFor();
  assert.equal(await late.locator('#join-room').isVisible(), false);
  assert.equal(await late.locator('#room-closed-link').getAttribute('href'), '/');
  assert.equal(new URL(late.url()).searchParams.has('room'), false);
  // 5. End while the guest is offline: results stay, ?room= leaves the URL, and the token is
  // dropped. The guest, back online, gets the short-lived final snapshot and sees the results.
  await guestContext.setOffline(true);
  await guest.locator('#game.offline').waitFor();
  await host.locator('#end-game').click();
  await host.locator('#results').waitFor({ state: 'visible' });
  assert.equal(new URL(host.url()).searchParams.has('room'), false);
  assert.equal(
    await host.evaluate((id) => sessionStorage.getItem('karuta-resume:' + id), room),
    null,
  );
  const finalResume = guest.waitForResponse((r) => r.url().endsWith('/resume'));
  await guestContext.setOffline(false);
  assert.equal((await finalResume).status(), 410);
  await guest.locator('#results').waitFor({ state: 'visible' });
  assert.match(await guest.locator('#results').innerText(), /ゲスト（あなた）\s*1枚/);
  assert.equal(await guest.locator('#game-phase').innerText(), '結果');
  assert.equal(new URL(guest.url()).searchParams.has('room'), false);
  assert.equal(
    await guest.evaluate((id) => sessionStorage.getItem('karuta-resume:' + id), room),
    null,
  );
  // 6. The old invite URL of the finished game: "finished", no join form.
  const after = await page(tokens.user_other);
  await after.goto(invite);
  await after.locator('#setup-title').filter({ hasText: 'この対戦は終了しました' }).waitFor();
  assert.equal(await after.locator('#join-room').isVisible(), false);
  assert.equal(await after.locator('#create-room').isVisible(), false, 'no host form for guests');
  assert.equal(await after.locator('#player-name').isVisible(), false);
  assert.equal(await after.locator('#game').isVisible(), false);
  assert.equal(new URL(after.url()).searchParams.has('room'), false);
  // 7. A lobby that expires before any card is read: no ranking, an "expired" message.
  const host2 = await page();
  await host2.goto(base);
  await host2.locator('#login').click();
  await host2.getByText('テスト利用者', { exact: true }).waitFor();
  await host2.locator('#demo').click();
  await host2.locator('#play-tab').click();
  await host2.locator('#player-name').fill('主催者');
  await host2.locator('#create-room').click();
  await host2.locator('#start-game').waitFor({ state: 'visible' });
  const invite2 = await host2.locator('#invite').inputValue();
  const guest2 = await page(tokens.user_other);
  await guest2.goto(invite2);
  await guest2.locator('#player-name').fill('まつ人');
  await guest2.locator('#join-room').click();
  await host2.locator('#players').getByText('まつ人', { exact: false }).waitFor();
  // The host can remove a player (confirm first); the removed page does not reconnect.
  const guest3 = await page(tokens.user_other);
  await guest3.goto(invite2);
  await guest3.locator('#player-name').fill('あばれる');
  await guest3.locator('#join-room').click();
  const kickButton = host2.getByRole('button', { name: 'あばれるさんを退出させる' });
  await kickButton.waitFor();
  assert.equal(await host2.getByRole('button', { name: 'まつ人さんを退出させる' }).count(), 1);
  assert.equal(await host2.locator('#players .kick').count(), 2, 'not on the host row');
  await guest3.locator('#players').getByText('まつ人', { exact: false }).waitFor();
  assert.equal(await guest3.locator('#players .kick').count(), 0, 'guests see no kick buttons');
  assert.equal(await guest2.locator('#players .kick').count(), 0);
  await kickButton.click();
  assert.ok(host2.dialogs.includes('confirm'));
  await guest3
    .locator('#setup-title')
    .filter({ hasText: '主催者によって退出になりました' })
    .waitFor();
  assert.equal(await guest3.locator('#game').isVisible(), false);
  assert.equal(await guest3.locator('#create-room').isVisible(), false);
  await host2.locator('#players').getByText('あばれる').waitFor({ state: 'detached' });
  await guest3.waitForTimeout(2500);
  assert.equal(
    await guest3.evaluate(
      (id) => sessionStorage.getItem('karuta-resume:' + id),
      new URL(invite2).searchParams.get('room'),
    ),
    null,
  );
  assert.doesNotMatch(await guest3.locator('#notice-text').innerText(), /つなぎ直しています/);
  const ns = await mf.getDurableObjectNamespace('ROOMS');
  await ns
    .get(ns.idFromString(new URL(invite2).searchParams.get('room')))
    .fetch('https://room/__expiry');
  for (const p of [host2, guest2]) {
    await p.locator('#results').waitFor({ state: 'visible' });
    assert.equal(
      await p.locator('#results h2').innerText(),
      '対戦が始まらないまま、有効期限が切れました',
    );
    assert.equal(await p.locator('#results .ranking').count(), 0);
    assert.doesNotMatch(await p.locator('#results').innerText(), /最多|引き分け|勝ち/);
    assert.match(await p.locator('#take-live').innerText(), /有効期限が切れました/);
  }
  assert.deepEqual(errors, []);
  console.log(
    'PASS reconnect: offline drop resumes with score, offline-without-close and silent dead socket (heartbeat) and unanswered tap (probe) recover, server idle close (4001) resumes the seat, host kick (confirm, no reconnect), expired-before-start screen, results from the final snapshot after ending offline, no host form on closed invites, host reload keeps host role and can end, beforeunload confirm, wrong token rejected, started/finished invite states, ?room= stripped after the end',
  );
} finally {
  await browser?.close();
  await mf.dispose();
}
