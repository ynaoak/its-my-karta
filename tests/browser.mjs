import { installClerkFixture } from './clerk-fixture.mjs';
import { existsSync } from 'node:fs';
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { setup } from './harness.mjs';
const { mf, tokens } = await setup();
let browser;
let checks = 0;
try {
  const base = (await mf.ready).origin;
  browser = await chromium.launch({
    executablePath:
      process.env.CHROMIUM_PATH ||
      (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : chromium.executablePath()),
    headless: true,
    args: ['--no-sandbox'],
  });
  const errors = [];
  async function page() {
    const context = await browser.newContext();
    const p = await context.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('dialog', (d) => d.accept());
    await installClerkFixture(p, tokens.user_host);
    await p.route('https://fonts.googleapis.com/**', (r) => r.abort());
    return p;
  }
  const host = await page();
  await host.goto(base);
  await host.locator('#login').waitFor({ state: 'visible' });
  await host.locator('#card-text').fill('ゲストの途中入力');
  await host.locator('#login').click();
  await host.getByText('テスト利用者', { exact: true }).waitFor();
  assert.equal(await host.locator('#card-text').inputValue(), '');
  checks++;
  assert.equal(await host.getByRole('tablist').count(), 1);
  assert.equal(await host.getByRole('tab').count(), 2);
  assert.equal(await host.locator('#editor-tab').getAttribute('aria-controls'), 'editor-screen');
  assert.equal(await host.locator('#editor-screen').getAttribute('role'), 'tabpanel');
  await host.locator('#editor-tab').focus();
  await host.keyboard.press('ArrowRight');
  assert.equal(await host.locator('#play-tab').getAttribute('aria-selected'), 'true');
  assert.equal(await host.locator('#play-tab').evaluate((e) => e === document.activeElement), true);
  await host.locator('#play-screen').waitFor({ state: 'visible' });
  await host.keyboard.press('ArrowLeft');
  assert.equal(await host.locator('#editor-tab').getAttribute('aria-selected'), 'true');
  await host.locator('#editor-screen').waitFor({ state: 'visible' });
  assert.equal(
    await host
      .locator('#play-tab')
      .innerText()
      .then((t) => t.includes('対戦・紙で遊ぶ')),
    true,
  );
  checks++;
  await host.locator('#demo').click();
  await host.locator('#deck-title').fill('ブラウザ保存かるた');
  await host.locator('#save-cloud').click();
  await host.locator('#active-deck').filter({ hasText: '版 1' }).waitFor();
  assert.equal(await host.locator('.deck-row').count(), 1);
  checks++;
  const other = await page();
  await other.goto(base);
  await other.locator('#login').click();
  await other.locator('.deck-row button').filter({ hasText: '開く' }).click();
  await other.locator('#card-count').filter({ hasText: '5 / 46' }).waitFor();
  await other.locator('#deck-title').fill('別の画面から更新');
  await other.locator('#save-cloud').click();
  await other.locator('#active-deck').filter({ hasText: '版 2' }).waitFor();
  checks++;
  await host.locator('#deck-title').fill('競合でも保持する編集');
  await host.locator('#save-cloud').click();
  await host.locator('#notice').filter({ hasText: '他の画面で更新' }).waitFor();
  assert.equal(await host.locator('#deck-title').inputValue(), '競合でも保持する編集');
  await host.locator('#copy-cloud').click();
  await host.locator('#notice').filter({ hasText: 'クラウドに保存しました' }).waitFor();
  checks++;
  await host.locator('#play-tab').click();
  await host.locator('#player-name').fill('主催者');
  await host.locator('#memorize').fill('0');
  await host.locator('#mode').selectOption('target');
  await host.locator('#target').fill('1');
  await host.locator('#create-room').click();
  await host.locator('#start-game').waitFor({ state: 'visible' });
  const invite = await host.locator('#invite').inputValue();
  checks++;
  const guest = await page();
  await guest.goto(base + '/?room=' + new URL(invite).searchParams.get('room'));
  await guest.locator('.hero').waitFor({ state: 'hidden' });
  await guest.locator('#player-name').fill('ゲスト');
  await guest.locator('#join-room').click();
  await guest.locator('#players').getByText('ゲスト', { exact: false }).waitFor();
  await host.locator('#start-game').click();
  await host.locator('#game-phase').filter({ hasText: '対戦中' }).waitFor();
  const text = await host.locator('#prompt-text').innerText();
  const kana = {
    'あさの ひかりで きょうも げんき': 'あ',
    'いちごを みんなで いただきます': 'い',
    'うみの なみが よんでいる': 'う',
    'えがおが あつまる たのしい ひ': 'え',
    'おつきさまに おやすみなさい': 'お',
  }[text];
  assert.ok(kana);
  await guest.getByRole('button', { name: kana + 'の札', exact: true }).click();
  await host.locator('#results').waitFor({ state: 'visible' });
  assert.match(await host.locator('#results').innerText(), /ゲスト の勝ち/);
  checks++;
  await host.locator('#editor-tab').click();
  await host.locator('#logout').click();
  await host.locator('#card-text').filter({}).waitFor();
  assert.equal(await host.locator('#card-text').inputValue(), 'ゲストの途中入力');
  checks++;
  const paper = await page();
  await paper.addInitScript(() => {
    window.__spoken = [];
    speechSynthesis.speak = (u) => window.__spoken.push(u.text);
  });
  await paper.goto(base);
  await paper.locator('#demo').click();
  await paper.goto(base + '/#table-play');
  await paper.reload();
  await paper.locator('#table-play').waitFor({ state: 'visible' });
  await paper.locator('#table-start').click();
  await paper.locator('#table-progress').filter({ hasText: '1 / 5 枚目' }).waitFor();
  assert.equal(await paper.evaluate(() => document.activeElement?.id), 'table-next');
  assert.equal(await paper.locator('#table-prev').isDisabled(), true);
  assert.equal((await paper.locator('#table-text').innerText()).length > 0, true);
  assert.equal((await paper.evaluate(() => window.__spoken)).length, 1);
  await paper.locator('#table-next').click();
  await paper.locator('#table-progress').filter({ hasText: '2 / 5 枚目' }).waitFor();
  await paper.locator('#table-prev').click();
  await paper.locator('#table-progress').filter({ hasText: '1 / 5 枚目' }).waitFor();
  assert.equal((await paper.evaluate(() => window.__spoken)).length, 3);
  await paper.locator('#table-next').click();
  await paper.locator('#table-progress').filter({ hasText: '2 / 5 枚目' }).waitFor();
  await paper.locator('#table-stop').click();
  await paper.locator('#table-reader').waitFor({ state: 'hidden' });
  await paper.locator('#table-start').click();
  for (let i = 0; i < 5; i++) await paper.locator('#table-next').click();
  await paper.locator('#table-text').filter({ hasText: 'すべての札を読みました' }).waitFor();
  assert.equal(await paper.locator('#table-announce').innerText(), 'すべての札を読みました');
  await paper.locator('#table-restart').waitFor({ state: 'visible' });
  assert.equal(await paper.evaluate(() => document.activeElement?.id), 'table-restart');
  checks++;
  await paper.locator('#table-print').click();
  await paper.locator('#print-sheet').waitFor({ state: 'visible' });
  assert.equal(await paper.locator('#print-sheet').getAttribute('role'), 'dialog');
  assert.equal(await paper.locator('#print-sheet').getAttribute('aria-modal'), 'true');
  assert.equal(
    await paper.evaluate(() =>
      ['header', 'main', 'footer'].every((t) => document.querySelector(t).inert),
    ),
    true,
  );
  assert.equal(
    await paper.evaluate(() => document.activeElement?.closest('#print-sheet') !== null),
    true,
  );
  assert.equal(await paper.evaluate(() => document.querySelector('body > .skip-link').inert), true);
  for (let i = 0; i < 6; i++) {
    await paper.keyboard.press('Tab');
    assert.equal(
      await paper.evaluate(() => !!document.activeElement?.closest('#print-sheet')),
      true,
    );
  }
  await paper.keyboard.press('Shift+Tab');
  assert.equal(await paper.evaluate(() => !!document.activeElement?.closest('#print-sheet')), true);
  assert.equal(await paper.locator('.pcard.torifuda').count(), 5);
  assert.equal(await paper.locator('.pcard.yomifuda').count(), 5);
  await paper.evaluate(() => {
    window.print = () => {
      window.__printed = true;
    };
  });
  await paper.locator('#print-go').click();
  await paper.waitForFunction(() => window.__printed === true);
  await paper.locator('#print-close').click();
  await paper.locator('#print-sheet').waitFor({ state: 'hidden' });
  assert.equal(await paper.evaluate(() => document.activeElement?.id), 'table-print');
  assert.equal(
    await paper.evaluate(() =>
      ['header', 'main', 'footer'].every((t) => !document.querySelector(t).inert),
    ),
    true,
  );
  checks++;
  await paper
    .locator('#print-close')
    .click()
    .catch(() => {});
  await paper.locator('#editor-tab').click();
  await paper.locator('#paper a[href$="#table-play"]').click();
  await paper.locator('#play-screen').waitFor({ state: 'visible' });
  assert.equal(await paper.locator('#editor-screen').isHidden(), true);
  const toast = await page();
  await toast.setViewportSize({ width: 375, height: 700 });
  await toast.goto(base);
  assert.equal(await toast.locator('#notice').isVisible(), false);
  await toast.locator('#save-card').click();
  await toast.locator('#notice').filter({ hasText: 'ログイン' }).waitFor({ state: 'visible' });
  const box = await toast.locator('#notice').boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= 700 && box.x >= 0 && box.x + box.width <= 375);
  assert.ok(
    parseFloat(await toast.locator('#notice').evaluate((n) => getComputedStyle(n).fontSize)) >= 14,
  );
  await toast.locator('#notice-close').click();
  await toast.locator('#notice').waitFor({ state: 'hidden' });
  await toast.locator('#demo').click();
  await toast.locator('#notice').waitFor({ state: 'visible' });
  assert.equal(await toast.locator('#notice-close').isHidden(), true);
  await toast.locator('#notice').waitFor({ state: 'hidden', timeout: 9000 });
  await toast.goto(base);
  await toast.keyboard.press('Tab');
  assert.equal(await toast.evaluate(() => document.activeElement?.className), 'skip-link');
  await toast.keyboard.press('Enter');
  assert.equal(await toast.evaluate(() => document.activeElement?.id), 'main');
  checks++;
  const empty = await page();
  await empty.goto(base + '/#table-play');
  await empty.locator('#table-demo').waitFor({ state: 'visible' });
  assert.equal(await empty.locator('#table-start').isDisabled(), true);
  assert.equal(await empty.evaluate(() => document.activeElement?.id), 'table-play-title');
  assert.match(await empty.locator('#table-status').innerText(), /まだ札がありません/);
  await empty.locator('#table-to-editor').click();
  await empty.locator('#editor-screen').waitFor({ state: 'visible' });
  await empty.locator('#paper a[href$="#table-play"]').click();
  await empty.locator('#table-demo').click();
  assert.equal(await empty.locator('#table-start').isEnabled(), true);
  await empty.locator('#table-start').click();
  await empty.locator('#table-progress').filter({ hasText: '1 / 5 枚目' }).waitFor();
  assert.equal(await empty.locator('#table-status').innerText(), '');
  checks++;
  await host.setViewportSize({ width: 390, height: 844 });
  await mkdir('.cache/evidence', { recursive: true });
  await host.screenshot({ path: '.cache/evidence/mobile.png', fullPage: true });
  assert.ok(await host.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await host.setViewportSize({ width: 1440, height: 1000 });
  await host.screenshot({ path: '.cache/evidence/desktop.png', fullPage: true });
  checks++;
  assert.deepEqual(errors, []);
  console.log(
    `PASS ${checks} browser groups: account-private drafts, cloud restore, revision conflict, two-browser game, guest capture, paper print sheet and reader mode, responsive layout`,
  );
} finally {
  await browser?.close();
  await mf.dispose();
}
