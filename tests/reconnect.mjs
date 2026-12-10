// Host reloads mid-play: the page resumes as the same player (score, host role) and can end the game.
import { installClerkFixture } from './clerk-fixture.mjs';
import { existsSync } from 'node:fs';
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { setup } from './harness.mjs';
const { mf, tokens } = await setup();
let browser;
try {
  const base = (await mf.ready).origin;
  browser = await chromium.launch({
    executablePath:
      process.env.CHROMIUM_PATH ||
      (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : chromium.executablePath()),
    args: ['--no-sandbox'],
  });
  const errors = [],
    dialogs = [];
  const context = await browser.newContext();
  const host = await context.newPage();
  host.on('pageerror', (e) => errors.push(e.message));
  host.on('dialog', (d) => {
    dialogs.push(d.type());
    d.accept();
  });
  await installClerkFixture(host, tokens.user_host);
  await host.route('https://fonts.googleapis.com/**', (r) => r.abort());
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
  const room = new URL(await host.locator('#invite').inputValue()).searchParams.get('room');
  await host.locator('#start-game').click();
  await host.locator('#game-phase').filter({ hasText: '対戦中' }).waitFor();
  const kana = {
    'あさの ひかりで きょうも げんき': 'あ',
    'いちごを みんなで いただきます': 'い',
    'うみの なみが よんでいる': 'う',
    'えがおが あつまる たのしい ひ': 'え',
    'おつきさまに おやすみなさい': 'お',
  }[await host.locator('#prompt-text').innerText()];
  assert.ok(kana);
  await host.getByRole('button', { name: kana + 'の札', exact: true }).click();
  const scored = () =>
    host.evaluate(() =>
      [...document.querySelectorAll('#players .player')].some((el) => /1/.test(el.textContent)),
    );
  await host.waitForFunction(
    () => document.querySelector('#players .me')?.textContent.includes('1'),
    null,
    { timeout: 10000 },
  );
  assert.ok(await scored());
  const saved = await host.evaluate((id) => sessionStorage.getItem('karuta-resume:' + id), room);
  assert.match(JSON.parse(saved).resume, /^[a-f0-9]{64}$/);
  await host.reload();
  assert.ok(dialogs.includes('beforeunload'), 'mid-game reload asks for confirmation');
  await host.locator('#game-phase').filter({ hasText: '対戦中' }).waitFor();
  await host.locator('#end-game').waitFor({ state: 'visible' });
  await host.waitForFunction(() =>
    document.querySelector('#players .me')?.textContent.includes('1'),
  );
  // A wrong token for the live room is rejected: the token is dropped and the join form stays.
  const other = await (await browser.newContext()).newPage();
  other.on('pageerror', (e) => errors.push(e.message));
  await installClerkFixture(other, tokens.user_other);
  await other.route('https://fonts.googleapis.com/**', (r) => r.abort());
  const playerId = JSON.parse(saved).playerId;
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
  await other.goto(base + '/?room=' + room);
  assert.equal((await rejected).status(), 403);
  await other.waitForFunction((id) => sessionStorage.getItem('karuta-resume:' + id) === null, room);
  assert.equal(await other.locator('#join-room').isVisible(), true);
  assert.equal(await other.locator('#end-game').isVisible(), false);
  await host.locator('#end-game').click();
  await host.locator('#results').waitFor({ state: 'visible' });
  assert.equal(
    await host.evaluate((id) => sessionStorage.getItem('karuta-resume:' + id), room),
    null,
  );
  assert.deepEqual(errors, []);
  console.log(
    'PASS reconnect: host reload mid-play resumes with score and host role, beforeunload confirm, end game after reload, wrong token rejected',
  );
} finally {
  await browser?.close();
  await mf.dispose();
}
