import { installClerkFixture } from './clerk-fixture.mjs';
import { existsSync } from 'node:fs';
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { setup } from './harness.mjs';
const { mf, tokens, api } = await setup({ joinLimit: 1000 });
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
  async function page(token = tokens.user_host) {
    const context = await browser.newContext();
    const p = await context.newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('dialog', (d) => d.accept());
    await installClerkFixture(p, token);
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
  await host.locator('.deck-row').first().waitFor();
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
  // Network failures, HTML error pages and bad files all surface Japanese messages, never raw errors.
  {
    const notice = (p) => p.locator('#notice-text');
    const failing = await page();
    await failing.goto(base);
    await failing.locator('#login').click();
    await failing.getByText('テスト利用者', { exact: true }).waitFor();
    await failing.locator('#demo').click();
    await failing.route('**/api/decks', (r) => r.abort('connectionfailed'));
    await failing.locator('#save-cloud').click();
    await notice(failing)
      .filter({ hasText: '通信できませんでした。接続を確認してもう一度お試しください' })
      .waitFor();
    assert.doesNotMatch(await notice(failing).innerText(), /Failed to fetch/);
    await failing.unroute('**/api/decks');
    await failing.route('**/api/decks', (r) =>
      r.fulfill({
        status: 502,
        contentType: 'text/html',
        body: '<html><body>Bad Gateway</body></html>',
      }),
    );
    await failing.locator('#save-cloud').click();
    await notice(failing).filter({ hasText: '通信エラー 502' }).waitFor();
    assert.doesNotMatch(await notice(failing).innerText(), /Unexpected token|JSON/);
    await failing.unroute('**/api/decks');
    // Import: not JSON, null, and a card that is null.
    for (const text of ['これはJSONではありません', 'null', '{"title":"x","cards":[null]}']) {
      await failing.locator('#import').setInputFiles({
        name: 'karuta.json',
        mimeType: 'application/json',
        buffer: Buffer.from(text),
      });
      await notice(failing)
        .filter({ hasText: /^(かるたのファイルの形式が正しくありません|札の形式が不正です)$/ })
        .waitFor();
      await failing.evaluate(() => document.getElementById('notice-close').click());
      await notice(failing).filter({ hasText: /^$/ }).waitFor({ state: 'attached' });
    }
    await failing.locator('#image-file').setInputFiles({
      name: 'broken.png',
      mimeType: 'image/png',
      buffer: Buffer.from('not really a png'),
    });
    await notice(failing)
      .filter({ hasText: '画像を読み込めません。別の画像を選んでください' })
      .waitFor();
    await failing.context().close();
  }
  checks++;
  // Cloud list: row buttons are named after the deck; focus moves to a sensible button after delete / load more.
  {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
      'base64',
    );
    const img = (
      await (
        await api('/api/upload/image', { method: 'POST', raw: png, user: 'user_other' })
      ).json()
    ).url;
    const make = async (user, title) => {
      const r = await api('/api/decks', {
        method: 'POST',
        user,
        data: { title, cards: [{ kana: 'あ', text: 'あさ', image: img }] },
      });
      assert.equal(r.status, 201);
    };
    for (const t of ['いち', 'にい', 'さん']) {
      await make('user_other', t);
      await new Promise((r) => setTimeout(r, 5));
    }
    const lister = await page(tokens.user_other);
    await lister.goto(base);
    await lister.locator('#login').click();
    await lister.locator('.deck-row').nth(2).waitFor();
    // Newest first: さん, にい, いち
    const names = await lister
      .locator('.deck-row button')
      .evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label')));
    assert.deepEqual(names, [
      '「さん」を開く',
      '「さん」を削除',
      '「にい」を開く',
      '「にい」を削除',
      '「いち」を開く',
      '「いち」を削除',
    ]);
    const focusedLabel = () =>
      lister.evaluate(
        () => document.activeElement?.getAttribute('aria-label') || document.activeElement?.id,
      );
    // Delete the middle row: focus lands on the next row's delete button.
    await lister.getByRole('button', { name: '「にい」を削除' }).click();
    await lister.locator('#notice-text').filter({ hasText: '削除しました' }).waitFor();
    assert.equal(await focusedLabel(), '「いち」を削除');
    // Delete the last row: focus lands on the previous row.
    await lister.getByRole('button', { name: '「いち」を削除' }).click();
    await lister.locator('.deck-row').nth(1).waitFor({ state: 'detached' });
    assert.equal(await focusedLabel(), '「さん」を削除');
    // Delete the only row: focus lands on the refresh button.
    await lister.getByRole('button', { name: '「さん」を削除' }).click();
    await lister.locator('.deck-row').first().waitFor({ state: 'detached' });
    assert.equal(await focusedLabel(), 'refresh-cloud');
    // 21 more decks: the last page loads and focus moves to its first new row.
    for (let i = 0; i < 22; i++) {
      await make('user_limit', 'デッキ' + String(i).padStart(2, '0'));
    }
    const pager = await page(tokens.user_limit);
    await pager.goto(base);
    await pager.locator('#login').click();
    await pager.locator('.deck-row').nth(19).waitFor();
    assert.equal(await pager.locator('#more-cloud').isVisible(), true);
    await pager.locator('#more-cloud').click();
    await pager.locator('.deck-row').nth(21).waitFor();
    assert.equal(await pager.locator('#more-cloud').isVisible(), false);
    assert.equal(
      await pager.evaluate(
        () =>
          document.activeElement ===
          document.querySelectorAll('.deck-row')[20].querySelector('button'),
      ),
      true,
    );
    await lister.context().close();
    await pager.context().close();
  }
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
  const words = {
    'あさの ひかりで きょうも げんき': 'あ',
    'いちごを みんなで いただきます': 'い',
    'うみの なみが よんでいる': 'う',
    'えがおが あつまる たのしい ひ': 'え',
    'おつきさまに おやすみなさい': 'お',
  };
  const streamer = await page();
  await streamer.goto(base);
  await streamer.locator('#login').click();
  await streamer.getByText('テスト利用者', { exact: true }).waitFor();
  await streamer.locator('#demo').click();
  await streamer.locator('#play-tab').click();
  await streamer.locator('#player-name').fill('配信者');
  // 覚える時間が空のまま作ろうとすると、その欄へ戻して知らせる
  await streamer.locator('#memorize').fill('');
  await streamer.locator('#create-room').click();
  await streamer
    .locator('#notice-text')
    .filter({ hasText: '覚える時間を入力してください' })
    .waitFor();
  assert.equal(await streamer.evaluate(() => document.activeElement?.id), 'memorize');
  assert.equal(await streamer.locator('#memorize').getAttribute('aria-invalid'), 'true');
  assert.equal(await streamer.locator('#start-game').isHidden(), true);
  await streamer.locator('#memorize').fill('0');
  await streamer.locator('#mode').selectOption('target');
  await streamer.locator('#target').fill('2');
  assert.equal(await streamer.locator('#duration').isHidden(), true);
  assert.equal(await streamer.locator('#target').isVisible(), true);
  await streamer.locator('#create-room').click();
  await streamer.locator('#start-game').waitFor({ state: 'visible' });
  // 参加直後はフォーカスが本文の先頭に落ちず、対戦の見出しへ移る
  await streamer.waitForFunction(() => document.activeElement?.id === 'game-title');
  assert.equal(
    await streamer.evaluate(() => document.activeElement.matches(':focus-visible')),
    false,
  );
  const listener = await page();
  await listener.setViewportSize({ width: 375, height: 700 });
  const invite2 = await streamer.locator('#invite').inputValue();
  await listener.goto(invite2 + '&view=stream');
  await listener.evaluate(() => localStorage.setItem('karuta-stream', '1'));
  await listener.reload();
  // 招待URLの着地：名前と参加ボタンだけ、名前にフォーカス、横スクロールなし
  await listener.locator('#join-room.primary').waitFor();
  assert.equal(await listener.evaluate(() => document.activeElement?.id), 'player-name');
  assert.equal(await listener.locator('#create-room').isHidden(), true);
  assert.ok((await listener.locator('#join-room').boundingBox()).y + 44 < 700);
  const noOverflow = () =>
    listener.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  assert.equal(await noOverflow(), true);
  await listener.locator('#player-name').fill('リスナー');
  await listener.locator('#player-name').press('Enter');
  await listener.locator('#game').waitFor({ state: 'visible' });
  // 狭い画面では保存済みの設定や ?view=stream があっても配信画面にしない
  assert.equal(
    await listener.evaluate(() => document.body.classList.contains('stream-mode')),
    false,
  );
  assert.equal(await listener.locator('#stream-toggle').isHidden(), true);
  assert.equal(await listener.locator('.play-setup').isHidden(), true);
  assert.equal(await listener.locator('#notice-text').innerText(), '');
  assert.equal(await noOverflow(), true);
  const timerBox = await listener.locator('#timer').boundingBox();
  assert.ok(timerBox.x >= 0 && timerBox.x + timerBox.width <= 375, JSON.stringify(timerBox));
  assert.equal(
    await listener.evaluate(() => document.querySelector('h1')?.getClientRects().length > 0),
    true,
  );
  await streamer.locator('#players').getByText('リスナー').waitFor();
  const bots = await page();
  await bots.goto(base + '/nope');
  await bots.evaluate(async (room) => {
    window.bots = [];
    for (let i = 1; i <= 10; i++) {
      const r = await fetch(`/api/rooms/${room}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `ながいなまえのさんかしゃ${i}` }),
      });
      const b = await r.json();
      const ws = new WebSocket(
        `${location.origin.replace('http', 'ws')}/api/rooms/${room}/ws?ticket=${b.ticket}`,
      );
      await new Promise((ok, ng) => ((ws.onopen = ok), (ws.onerror = ng)));
      window.bots.push(ws);
    }
  }, new URL(invite2).searchParams.get('room'));
  await streamer.locator('#players .player').nth(11).waitFor();
  const inView = (sel) =>
    streamer.evaluate(
      (sel) =>
        [...document.querySelectorAll(sel)].every((e) => {
          const r = e.getBoundingClientRect();
          return (
            r.width > 0 &&
            r.top >= 0 &&
            r.left >= 0 &&
            r.bottom <= innerHeight &&
            r.right <= innerWidth
          );
        }),
      sel,
    );
  assert.equal(await streamer.locator('#stream-toggle').getAttribute('aria-pressed'), 'false');
  await streamer.locator('#stream-toggle').click();
  assert.equal(
    await streamer.evaluate(() => document.body.classList.contains('stream-mode')),
    true,
  );
  assert.equal(await streamer.locator('#stream-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(await streamer.locator('#stream-toggle').innerText(), '通常画面に戻る');
  assert.equal(await streamer.locator('body > header').isHidden(), true);
  assert.equal(await streamer.locator('.hero').isHidden(), true);
  assert.equal(await streamer.locator('footer').isHidden(), true);
  assert.deepEqual(
    await streamer.evaluate(() => [document.documentElement.scrollHeight, innerHeight]),
    [720, 720],
  );
  assert.equal(await streamer.locator('#yomi-flip.is-back').count(), 1);
  // 札が飛ばされる前の合図は、720pの配信画面でも16px以上
  assert.ok(
    (await streamer.evaluate(() =>
      parseFloat(getComputedStyle(document.getElementById('card-timeout-text')).fontSize),
    )) >= 16,
  );
  assert.equal(await streamer.locator('#players .player').count(), 12);
  // 横にスクロールする参加者一覧はキーボードでも届くようにする
  assert.deepEqual(
    await streamer.evaluate(() =>
      ['tabindex', 'role', 'aria-label'].map((a) =>
        document.getElementById('players').getAttribute(a),
      ),
    ),
    ['0', 'group', '参加者と得点'],
  );
  // 切断した人は、名前の省略とは別の縮まない印で示す
  await bots.evaluate(() => window.bots.pop().close());
  await streamer.locator('#players .player.disconnected .offline-mark').waitFor();
  const markFits = (p) =>
    p.evaluate(() => {
      const row = document.querySelector('#players .player.disconnected'),
        cell = row.querySelector('.player-name').getBoundingClientRect(),
        mark = row.querySelector('.offline-mark').getBoundingClientRect(),
        other = document
          .querySelector('#players .player:not(.disconnected) .player-name')
          .getBoundingClientRect(),
        box = row.getBoundingClientRect();
      return [
        mark.width > 0 && mark.right <= cell.right + 1 && mark.right <= box.right,
        Math.abs(cell.width - other.width) <= 1 || !document.body.classList.contains('stream-mode'),
        row.querySelector('.pname').textContent.includes('切断'),
      ];
    });
  assert.deepEqual(await markFits(streamer), [true, true, false]);
  await listener.locator('#players .player.disconnected .offline-mark').waitFor();
  assert.deepEqual((await markFits(listener)).slice(0, 1), [true]);
  assert.equal(await inView('#players .player, #timer, .game-head h2'), true);
  // 配信中は招待URLを伏せ、「URLを表示」で見せる。コピーは本物のURL
  assert.equal(await streamer.locator('#invite').isHidden(), true);
  assert.equal(await streamer.locator('#invite-mask').isVisible(), true);
  await streamer.locator('#reveal-invite').click();
  assert.equal(await streamer.locator('#invite').isVisible(), true);
  assert.equal(await streamer.locator('#reveal-invite').getAttribute('aria-pressed'), 'true');
  await streamer.locator('#reveal-invite').click();
  assert.equal(await streamer.locator('#invite').isHidden(), true);
  await streamer.locator('#start-game').click();
  await streamer.waitForFunction(() => !!document.activeElement?.closest('#board'));
  for (const round of [1, 2]) {
    await streamer.locator('#replay').waitFor({ state: 'visible' });
    await streamer.locator('#yomi-flip:not(.is-back)').waitFor();
    const said = await streamer.locator('#prompt-text').innerText();
    const k = words[said];
    assert.ok(k, said);
    assert.equal(await streamer.locator('.yomi-front #prompt-text').isVisible(), true);
    // 分かち書きの読み札は語の途中で折らないよう keep-all にする
    assert.deepEqual(
      await streamer
        .locator('#prompt-text')
        .evaluate((e) => [e.classList.contains('spaced'), getComputedStyle(e).wordBreak]),
      [true, 'keep-all'],
    );
    const last = await streamer.locator('#board button').last().boundingBox();
    assert.ok(last.y + last.height <= 720 && last.x + last.width <= 1280);
    assert.equal(await inView('#players .player'), true);
    if (round === 2) {
      // 前の読み札で札を押した人のフォーカスが残り、お手つき表示は消えている
      assert.equal(
        await listener.evaluate(() => !!document.activeElement?.closest('#board')),
        true,
      );
      assert.equal(await streamer.locator('#game-message').innerText(), '');
    }
    if (round === 1) {
      // お手つきした人はその札の間は取れないので、配信者が間違え、リスナーが取る
      const wrong = Object.values(words).find((x) => x !== k);
      await streamer.getByRole('button', { name: wrong + 'の札', exact: true }).click();
      await streamer.locator('#game-message').filter({ hasText: 'お手つき' }).waitFor();
      // お手つき中は札を押せない表示にし、参加者一覧にも印を出す
      await streamer.locator('#game.locked').waitFor();
      assert.equal(await streamer.locator('#lock-note').getAttribute('hidden'), null);
      assert.equal(
        await streamer.locator('#board button:not(:disabled)[aria-disabled="false"]').count(),
        0,
      );
      await listener.locator('#players .player.locked').filter({ hasText: '配信者' }).waitFor();
      assert.equal(await listener.locator('#players .player.locked').count(), 1);
      // 印があっても文字は薄くせず、名前の欄の幅も色の帯も変えない
      assert.deepEqual(
        await streamer.evaluate(() => {
          const row = document.querySelector('#players .player.locked'),
            other = document.querySelector('#players .player:not(.locked) .player-name'),
            name = row.querySelector('.player-name');
          let opacity = 1;
          for (let e = name; e && e !== document.body; e = e.parentElement)
            opacity *= Number(getComputedStyle(e).opacity);
          return [
            opacity,
            Math.abs(name.getBoundingClientRect().width - other.getBoundingClientRect().width) <= 1,
            getComputedStyle(row).borderLeftStyle,
          ];
        }),
        [1, true, 'solid'],
      );
    } else await streamer.emulateMedia({ reducedMotion: 'reduce' });
    await listener.getByRole('button', { name: k + 'の札', exact: true }).click();
    const message = `リスナーさんが『${k}』の札をとった！`;
    await streamer.locator('#take-toast').filter({ hasText: message }).waitFor();
    // 読み札が変わったら、得点の演出を待たずにお手つきの印を外す
    if (round === 1)
      await streamer
        .locator('#players .player.locked')
        .waitFor({ state: 'detached', timeout: 1000 });
    await streamer.locator('.take-badge').filter({ hasText: 'リスナーさん' }).first().waitFor();
    assert.ok((await streamer.locator('#take-live').innerText()).startsWith(message));
    await streamer
      .locator('#players .player')
      .filter({ hasText: 'リスナー' })
      .locator('.score')
      .filter({ hasText: `${round}枚` })
      .waitFor();
    await listener
      .locator('#take-toast')
      .filter({ hasText: `あなたが『${k}』` })
      .waitFor();
    const toastBox = await listener.locator('#take-toast').boundingBox();
    assert.ok(toastBox.x >= 0 && toastBox.x + toastBox.width <= 375, JSON.stringify(toastBox));
    assert.ok(toastBox.height < 120, JSON.stringify(toastBox));
  }
  await streamer.locator('#results').waitFor({ state: 'visible' });
  // 勝者を読み上げ、最後に札を押した人のフォーカスは結果見出しへ移る
  await listener.locator('#results h2').waitFor();
  await listener.waitForFunction(() => document.activeElement?.matches('#results h2'));
  assert.equal(
    await listener.evaluate(() => document.activeElement.matches(':focus-visible')),
    false,
  );
  assert.match(await listener.locator('#take-live').innerText(), /あなたの勝ち/);
  assert.match(await streamer.locator('#take-live').innerText(), /リスナーさんの勝ち/);
  assert.equal(await noOverflow(), true);
  assert.equal(await streamer.locator('#results .ranking li').count(), 12);
  await streamer.waitForTimeout(400);
  assert.equal(await inView('#results h2, #results .ranking li'), true);
  assert.match(
    await streamer.locator('#results .ranking li.win').innerText(),
    /1位[\s\S]*リスナー[\s\S]*2枚/,
  );
  await streamer.locator('.fly-card').waitFor({ state: 'detached' });
  await streamer.keyboard.press('Escape');
  assert.equal(
    await streamer.evaluate(() => document.body.classList.contains('stream-mode')),
    false,
  );
  assert.equal(await streamer.locator('#stream-toggle').getAttribute('aria-pressed'), 'false');
  await listener.setViewportSize({ width: 1280, height: 720 });
  await listener.locator('body.stream-mode #stream-toggle[aria-pressed="true"]').waitFor();
  await bots.close();
  checks++;
  // 200文字の読み札でも札からはみ出さない（配信画面・通常画面とも）
  const longp = await page();
  const longSockets = [];
  await longp.routeWebSocket(/\/ws\?/, (ws) => {
    longSockets.push(ws);
    ws.connectToServer();
  });
  await longp.goto(base);
  await longp.locator('#login').click();
  await longp.getByText('テスト利用者', { exact: true }).waitFor();
  await longp.locator('#demo').click();
  const longText =
    '春の野原で小さなうさぎがぴょんぴょん跳ねて、みんなと一緒に花を摘んだり歌を歌ったりしながら'
      .repeat(5)
      .slice(0, 200);
  // 閉じるときに保存し直されるので、次の読み込みの直前に書き換える
  await longp.addInitScript((t) => {
    for (const k of Object.keys(localStorage).filter((k) => k.startsWith('karuta-draft:'))) {
      const d = JSON.parse(localStorage.getItem(k));
      for (const c of d.cards) c.text = c.kana + t.slice(1);
      localStorage.setItem(k, JSON.stringify(d));
    }
  }, longText);
  await longp.reload();
  await longp.locator('#login').click();
  await longp.getByText('テスト利用者', { exact: true }).waitFor();
  await longp.locator('#play-tab').click();
  await longp.locator('#memorize').fill('0');
  await longp.locator('#player-name').fill('ながい');
  await longp.locator('#player-name').press('Enter');
  await longp.locator('#start-game').waitFor({ state: 'visible' });
  await longp.locator('#stream-toggle').click();
  await longp.locator('#start-game').click();
  await longp.locator('#yomi-flip:not(.is-back)').waitFor();
  const fits = () =>
    longp.evaluate(() => {
      const box = document.querySelector('.yomi-front'),
        text = document.getElementById('prompt-text');
      return [
        [...text.textContent].length,
        box.scrollHeight <= box.clientHeight + 1,
        parseFloat(getComputedStyle(text).fontSize) >= 12,
      ];
    });
  assert.deepEqual(await fits(), [200, true, true]);
  assert.equal(
    await longp.locator('#prompt-text').evaluate((e) => e.classList.contains('spaced')),
    false,
  );
  await longp.setViewportSize({ width: 1366, height: 768 });
  await longp.waitForTimeout(100);
  assert.deepEqual(await fits(), [200, true, true]);
  await longp.locator('#stream-toggle').click();
  await longp.waitForTimeout(100);
  assert.deepEqual(await fits(), [200, true, true]);
  await longp.setViewportSize({ width: 375, height: 700 });
  await longp.waitForTimeout(100);
  assert.deepEqual(await fits(), [200, true, true]);
  // ひとりでお手つきすると全員お手つき扱いになり、札を飛ばしたことを知らせる
  const said = await longp.locator('#prompt-text').innerText();
  const wrongCard = await longp.evaluate(
    (k) =>
      [...document.querySelectorAll('#board button:not(:disabled)')]
        .map((b) => b.getAttribute('aria-label'))
        .find((l) => l !== k + 'の札'),
    [...said][0],
  );
  await longp.getByRole('button', { name: wrongCard, exact: true }).click();
  await longp.locator('#take-toast').filter({ hasText: '全員お手つきのため次の札へ' }).waitFor();
  assert.equal(await longp.locator('#take-live').innerText(), '全員お手つきのため次の札へ');
  // 30秒で札が飛ばされる前の最後の5秒は、読み札に合図を出す（端末の時計を26秒進めて確かめる）
  await longp.locator('#yomi-flip:not(.is-back)').waitFor();
  assert.equal(await longp.locator('#card-timeout').isHidden(), true);
  await longp.evaluate(() => {
    const real = Date.now;
    window.__realNow = real;
    Date.now = () => real() + 26_000;
  });
  await longp.locator('#card-timeout').waitFor();
  assert.match(await longp.locator('#card-timeout-text').innerText(), /^あと[1-5]秒で次の札へ$/);
  await longp
    .locator('#take-live')
    .filter({ hasText: /^あと[1-5]秒で次の札へ$/ })
    .waitFor();
  await longp.evaluate(() => (Date.now = window.__realNow));
  await longp.locator('#card-timeout').waitFor({ state: 'hidden' });
  // 通信が切れている間は札を押せない表示にし、つながり直したら戻す
  await longp.context().setOffline(true);
  for (const ws of longSockets) await ws.close({ code: 1006 }).catch(() => ws.close());
  await longp.locator('#conn-note').waitFor();
  assert.equal(
    await longp.locator('#board button:not(:disabled)[aria-disabled="false"]').count(),
    0,
  );
  await longp.context().setOffline(false);
  await longp.locator('#conn-note').waitFor({ state: 'hidden', timeout: 15_000 });
  await longp.locator('#yomi-flip:not(.is-back)').waitFor();
  assert.ok(
    (await longp.locator('#board button:not(:disabled)[aria-disabled="false"]').count()) > 0,
  );
  // だれも札をとらずに終わったら、名前を並べずに引き分けと書く
  await longp.locator('#end-game').click();
  await longp.locator('#results h2').waitFor();
  assert.equal(
    await longp.locator('#results h2').innerText(),
    '引き分け（だれも札をとりませんでした）',
  );
  await longp.close();
  checks++;
  await host.locator('#editor-tab').click();
  await host.locator('#logout').click();
  await host.locator('#card-text').filter({}).waitFor();
  assert.equal(await host.locator('#card-text').inputValue(), 'ゲストの途中入力');
  checks++;
  // 勝利条件ごとに、既定値と整数の入力で対戦をつくれる。範囲外は理由と欄を示す
  const modes = await page();
  for (const [mode, typed] of [
    ['all', {}],
    ['time', {}],
    ['target', {}],
    ['all', { memorize: '1' }],
    ['time', { memorize: '3', duration: '10' }],
    ['target', { target: '4' }],
    ['all', { stale: true }],
  ]) {
    await modes.goto(base);
    await modes.locator('#login').click();
    await modes.getByText('テスト利用者', { exact: true }).waitFor();
    if (!(await modes.locator('#card-count').innerText()).startsWith('5'))
      await modes.locator('#demo').click();
    await modes.locator('#play-tab').click();
    await modes.locator('#mode').selectOption(mode);
    if (typed.stale) {
      // 時間内モードで対戦時間を消してから全札に戻しても、隠れた欄の値で止まらない
      await modes.locator('#mode').selectOption('time');
      await modes.locator('#duration').fill('');
      await modes.locator('#mode').selectOption('all');
    } else
      for (const [id, value] of Object.entries(typed)) await modes.locator('#' + id).fill(value);
    if (mode === 'time' && !typed.duration && !typed.stale) {
      await modes.locator('#duration').fill('0.1');
      await modes.locator('#player-name').fill('もーど');
      await modes.locator('#create-room').click();
      await modes
        .locator('#notice-text')
        .filter({ hasText: '対戦時間は0.17（10秒）〜60分で入力してください' })
        .waitFor();
      assert.equal(await modes.evaluate(() => document.activeElement?.id), 'duration');
      await modes.locator('#duration').fill('5');
    }
    if (mode === 'target' && typed.target) {
      // 札が5枚なら、目標の枚数10は札の枚数を理由に止める
      await modes.locator('#target').fill('10');
      await modes.locator('#player-name').fill('もーど');
      await modes.locator('#create-room').click();
      await modes
        .locator('#notice-text')
        .filter({ hasText: '目標の枚数は1〜5枚の整数で入力してください' })
        .waitFor();
      assert.equal(await modes.evaluate(() => document.activeElement?.id), 'target');
      await modes.locator('#target').fill(typed.target);
    }
    await modes.locator('#player-name').fill('もーど');
    await modes.locator('#create-room').click();
    await modes
      .locator('#start-game')
      .waitFor({ state: 'visible', timeout: 8000 })
      .catch(async (e) => {
        throw new Error(
          `${mode} ${JSON.stringify(typed)}: ${await modes.locator('#notice-text').innerText()} ${e.message}`,
        );
      });
  }
  // 開始前に主催者が終了したら、参加者には引き分けではなく取りやめと伝える
  const cancelGuest = await page();
  await cancelGuest.goto(await modes.locator('#invite').inputValue());
  await cancelGuest.locator('#player-name').fill('さんか');
  await cancelGuest.locator('#join-room').click();
  await modes.locator('#players').getByText('さんか').waitFor();
  await modes.locator('#end-game').click();
  await cancelGuest
    .locator('#results h2')
    .filter({ hasText: '主催者が対戦を取りやめました' })
    .waitFor();
  assert.equal(await cancelGuest.locator('#results .ranking').count(), 0);
  assert.doesNotMatch(await cancelGuest.locator('#results').innerText(), /最多|引き分け/);
  await cancelGuest.close();
  await modes.close();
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
  // Exercise the explicit system-voice setting; chibi-tts has a real WASM test.
  await paper.locator('#table-voice').evaluate((select) => {
    select.value = '';
    select.dispatchEvent(new Event('change'));
  });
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
  const order = await paper.locator('#table-text').innerText();
  // 再読み込みしても「続きから読む」で同じ札から再開できる
  await paper.reload();
  await paper.locator('#table-resume').waitFor({ state: 'visible' });
  assert.equal(await paper.locator('#table-resume').innerText(), '続きから読む（2 / 5 枚目）');
  assert.equal(await paper.locator('#table-start').innerText(), '最初から');
  assert.equal(await paper.evaluate(() => document.activeElement?.id), 'table-resume');
  await paper.locator('#table-resume').click();
  await paper.locator('#table-progress').filter({ hasText: '2 / 5 枚目' }).waitFor();
  assert.equal(await paper.locator('#table-text').innerText(), order);
  assert.equal(await paper.evaluate(() => document.activeElement?.id), 'table-next');
  // 「やめる」でも位置は残り、「最初から」で読み直すと消える
  await paper.locator('#table-stop').click();
  await paper.locator('#table-resume').filter({ hasText: '2 / 5 枚目' }).waitFor();
  assert.equal(await paper.evaluate(() => document.activeElement?.id), 'table-resume');
  await paper.locator('#table-resume').click();
  await paper.locator('#table-progress').filter({ hasText: '2 / 5 枚目' }).waitFor();
  await paper.locator('#table-stop').click();
  await paper.locator('#table-reader').waitFor({ state: 'hidden' });
  await paper.locator('#table-start').click();
  for (let i = 0; i < 5; i++) await paper.locator('#table-next').click();
  await paper.locator('#table-text').filter({ hasText: 'すべての札を読みました' }).waitFor();
  assert.equal(await paper.locator('#table-announce').innerText(), 'すべての札を読みました');
  await paper.locator('#table-restart').waitFor({ state: 'visible' });
  assert.equal(await paper.evaluate(() => document.activeElement?.id), 'table-restart');
  assert.equal(
    await paper.evaluate(() =>
      Object.keys(localStorage).some((k) => k.startsWith('karuta-table:')),
    ),
    false,
  );
  checks++;
  await paper.locator('#table-print').click();
  await paper.locator('#print-sheet').waitFor({ state: 'visible' });
  assert.equal(await paper.locator('#print-sheet').getAttribute('role'), 'dialog');
  assert.equal(await paper.locator('#print-sheet').getAttribute('aria-modal'), 'true');
  assert.deepEqual(
    await paper.evaluate(() => {
      const t = document.querySelector('#print-sheet .ptext');
      return [t.classList.contains('spaced'), getComputedStyle(t).wordBreak];
    }),
    [true, 'keep-all'],
  );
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
  // 札46枚・12人の配信画面：読み札の文字の大きさ、順位表が収まること、退出ボタンの代わりの文字、フォーカス
  const image = (
    await (
      await api('/api/upload/image', { method: 'POST', raw: await readFile('public/icon-192.png') })
    ).json()
  ).url;
  const bigCards = [
    ...'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん',
  ].map((k) => ({ kana: k, text: k + 'かるたの よみふだ です たのしく あそぼう', image }));
  const bigRoom = await (
    await api('/api/rooms', {
      method: 'POST',
      data: { cards: bigCards, rules: { mode: 'all', memorizeSeconds: 0 } },
    })
  ).json();
  const big = await page();
  await big.setViewportSize({ width: 1280, height: 720 });
  await big.goto(`${base}/?room=${bigRoom.id}&view=stream`);
  await big.locator('#login').click();
  await big.getByText('テスト利用者', { exact: true }).waitFor();
  await big.locator('#player-name').fill('はいしんしゃ');
  await big.locator('#join-room').click();
  await big.locator('#start-game').waitFor({ state: 'visible' });
  if (!(await big.evaluate(() => document.body.classList.contains('stream-mode'))))
    await big.locator('#stream-toggle').click();
  const bigBots = [];
  const joinBots = async (room, n, list) => {
    for (let i = 0; i < n; i++) {
      const name = i % 2 ? 'ながいなまえのリスナーさんです' : `ゲスト${list.length + 1}`;
      const j = await (
        await api(`/api/rooms/${room}/join`, { method: 'POST', data: { name }, user: null })
      ).json();
      const r = await mf.dispatchFetch(
        `https://karta.test/api/rooms/${room}/ws?ticket=${j.ticket}`,
        {
          headers: { Upgrade: 'websocket' },
        },
      );
      const ws = r.webSocket,
        states = [];
      ws.accept();
      ws.addEventListener('message', (e) => {
        const m = JSON.parse(e.data);
        if (m.type === 'state') states.push(m);
      });
      list.push({ ws, states });
    }
  };
  // 札が読まれていて、時間切れまで3秒以上ある最新の状態を待つ（時間切れの直後に札を取りにいって、
  // 次の札までの間（札のない状態）に当たらないようにする）
  const liveCard = async (bot) => {
    for (let i = 0; i < 500; i++) {
      const s = bot.states.at(-1);
      if (s?.prompt && s.cardTimeoutAt - Date.now() > 3000) return s;
      await big.waitForTimeout(100);
    }
    assert.fail('no live card');
  };
  const addBots = async (n) => {
    await joinBots(bigRoom.id, n, bigBots);
    await big.locator('#players .player').nth(bigBots.length).waitFor();
  };
  // 行がすべて画面内にあるか、順位表の中を送れば最後の行まで画面内に出せる
  const rowsReachable = () =>
    big.evaluate(() => {
      const list = document.getElementById('players'),
        box = list.getBoundingClientRect(),
        rows = [...list.children],
        inside = (r) => r.top >= -1 && r.bottom <= innerHeight + 1,
        scrolls =
          getComputedStyle(list).overflowY === 'auto' && list.scrollHeight > list.clientHeight;
      const all = rows.every((e) => {
        const r = e.getBoundingClientRect();
        return inside(r) && r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
      });
      list.scrollTop = list.scrollHeight;
      const last = rows.at(-1).getBoundingClientRect(),
        reach = inside(last) && last.bottom <= box.bottom + 1;
      list.scrollTop = 0;
      return { fits: inside(box), all, reach: all || (scrolls && reach), n: rows.length };
    });
  // 順位表は枠に収まるまで「ふつう→詰める→2列」と段階を上げる。どの人数でも全員の行が枠と画面の中にあり、
  // 退出ボタンは24px四方以上で、どの2つも重ならない（2列で詰めても上下の行のボタンが食い込まない）
  const kicksBig = () =>
    big.evaluate(() => {
      const rects = [...document.querySelectorAll('#players .kick')].map((k) =>
        k.getBoundingClientRect(),
      );
      const apart = rects.every((a, i) =>
        rects
          .slice(i + 1)
          .every(
            (b) =>
              Math.min(a.right, b.right) - Math.max(a.left, b.left) <= 0.01 ||
              Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= 0.01,
          ),
      );
      return apart && rects.every((r) => r.width >= 23.5 && r.height >= 23.5);
    });
  const bothSizes = async (n) => {
    for (const [width, height] of [
      [900, 600],
      [1280, 720],
    ]) {
      await big.setViewportSize({ width, height });
      await big.waitForTimeout(200);
      assert.deepEqual(
        { ...(await rowsReachable()), kicks: await kicksBig() },
        { fits: true, all: true, reach: true, n, kicks: true },
        `${n} players at ${width}x${height}`,
      );
    }
  };
  await addBots(4);
  await bothSizes(5);
  await addBots(3);
  await bothSizes(8);
  await addBots(4);
  await bothSizes(12);
  await big.setViewportSize({ width: 900, height: 600 });
  await big.waitForTimeout(200);
  // 900pxの2列でも、長い名前に44px以上の幅を残す
  assert.ok(
    await big.evaluate(
      () =>
        document.getElementById('players').classList.contains('two-col') &&
        [...document.querySelectorAll('#players .pname')]
          .filter((e) => e.textContent.startsWith('ながい'))
          .every((e) => e.clientWidth >= 44),
    ),
  );
  const nameFont = await big.evaluate(() =>
    parseFloat(getComputedStyle(document.querySelector('#players .pname')).fontSize),
  );
  assert.ok(nameFont >= 12, String(nameFont));
  await big.setViewportSize({ width: 1280, height: 720 });
  await big.waitForTimeout(200);
  // アイコンのフォントが読めないときは、アイコン名の文字ではなく × を見せる
  assert.deepEqual(
    await big.evaluate(() => {
      const kick = document.querySelector('#players .kick'),
        row = kick.closest('.player').getBoundingClientRect(),
        r = kick.getBoundingClientRect();
      return [
        document.body.classList.contains('icons-ready'),
        getComputedStyle(kick.querySelector('.material-symbols-outlined')).display,
        getComputedStyle(kick.querySelector('.kick-mark'), '::before').content.includes('×'),
        kick.innerText.includes('person_remove'),
        // 詰めた行では退出ボタン（24px四方）が行の間にはみ出してよい（上下の行のボタンとは重ならない）
        r.right <= row.right + 1 && r.top >= row.top - 3 && r.bottom <= row.bottom + 3,
      ];
    }),
    [false, 'none', true, false, true],
  );
  await big.locator('#start-game').click();
  await big.locator('#yomi-flip:not(.is-back)').waitFor();
  await big.waitForTimeout(300);
  const bigLayout = () =>
    big.evaluate(() => ({
      font: parseFloat(getComputedStyle(document.getElementById('prompt-text')).fontSize),
      card: document.querySelector('#board button').getBoundingClientRect().width,
      board: document.getElementById('board').getBoundingClientRect().bottom <= innerHeight,
    }));
  const at720 = await bigLayout();
  assert.ok(at720.font >= 24 && at720.card >= 84 && at720.board, JSON.stringify(at720));
  // 960x540・12人でお手つきの文言が出ても、読み札（22字ほど）は縮みすぎず、文が切れない（入らなければ送れる）。
  // 文言は1行に収め、全文は要素に残す（読み上げ用）
  await big.setViewportSize({ width: 960, height: 540 });
  await big.waitForTimeout(200);
  const bigSaid = await big.locator('#prompt-text').innerText();
  const miss = bigCards.find((c) => !bigSaid.startsWith(c.kana)).kana;
  await big.getByRole('button', { name: miss + 'の札', exact: true }).click();
  await big.locator('#game-message').filter({ hasText: 'お手つき' }).waitFor();
  await big.waitForTimeout(300);
  const missed540 = await big.evaluate(() => {
    const box = document.querySelector('.yomi-front'),
      text = document.getElementById('prompt-text'),
      msg = document.getElementById('game-message');
    return {
      len: [...text.textContent].length,
      font: parseFloat(getComputedStyle(text).fontSize),
      shown:
        (box.scrollHeight <= box.clientHeight + 1 && text.scrollHeight <= text.clientHeight + 1) ||
        (text.tabIndex === 0 && getComputedStyle(text).overflowY === 'auto'),
      card: Math.round(box.getBoundingClientRect().height),
      msg: msg.textContent.includes('次の読み札まで札はとれません') && msg.clientHeight < 40,
    };
  });
  assert.ok(
    missed540.len >= 22 && missed540.font >= 14 && missed540.shown && missed540.msg,
    JSON.stringify(missed540),
  );
  assert.deepEqual(await rowsReachable(), { fits: true, all: true, reach: true, n: 12 });
  assert.equal(await kicksBig(), true, 'kicks at 960x540 with a message');
  // 低い画面（900x500）で札が多く12人でも、文言の行があるとき順位表の全員の行が枠の中に見え、退出ボタンは重ならない。
  // お手つきの知らせは1行に省いてよいが、期限・主催者あての知らせ・接続の知らせは省かずに全文を見せる
  const msgShown = () =>
    big.evaluate(() => {
      const m = document.getElementById('game-message'),
        r = m.getBoundingClientRect(),
        cs = getComputedStyle(m);
      return {
        wide: m.scrollWidth <= m.clientWidth,
        tall: m.scrollHeight <= m.clientHeight + 1,
        clamp: cs.webkitLineClamp === 'none' && cs.textOverflow !== 'ellipsis',
        inView: r.top >= 0 && r.bottom <= innerHeight + 1,
      };
    });
  const note = (text) =>
    big.evaluate((t) => {
      const m = document.getElementById('game-message');
      m.classList.remove('brief');
      m.textContent = t;
    }, text);
  for (const [width, height] of [
    [900, 500],
    [960, 540],
  ]) {
    await big.setViewportSize({ width, height });
    await big.waitForTimeout(250);
    assert.deepEqual(
      { ...(await rowsReachable()), kicks: await kicksBig() },
      { fits: true, all: true, reach: true, n: 12, kicks: true },
      `miss message at ${width}x${height}`,
    );
    for (const text of [
      '招待URLの期限まであと2分です。期限になると対戦が終わります',
      '主催者と同じ通信環境の人なので、退出させても同じ端末から再参加できます。必要なら招待URLを作り直してください',
      '接続が切れました。ページを再読み込みすると、同じ参加者として戻れます。',
    ]) {
      await note(text);
      await big.waitForTimeout(250);
      // 960x540で3行の知らせが出ても、見出しを見た目だけ外して下の余白を詰め、22字ほどの読み札を16px以上で見せる
      if (width === 960) {
        const shown = await big.evaluate(() => {
          const t = document.getElementById('prompt-text');
          return {
            len: [...t.textContent].length,
            font: parseFloat(getComputedStyle(t).fontSize),
            // 見出しは見た目だけ外す（読み上げには残す）
            label: document.getElementById('prompt-label').getBoundingClientRect().width <= 1,
          };
        });
        assert.ok(
          shown.len >= 22 && shown.font >= 16 && shown.label,
          `${text.slice(0, 8)} ${JSON.stringify(shown)}`,
        );
      }
      assert.deepEqual(
        { ...(await rowsReachable()), kicks: await kicksBig(), msg: await msgShown() },
        {
          fits: true,
          all: true,
          reach: true,
          n: 12,
          kicks: true,
          msg: { wide: true, tall: true, clamp: true, inView: true },
        },
        `${text.slice(0, 8)} at ${width}x${height}`,
      );
    }
  }
  await note('');
  // 12pxでも入らないほど長い読み札は、文の部分だけを送れる枠にし、キーボードで届くようにして、
  // 下端のぼかしと下向きの印で続きがあると見せる。最後まで送ると印は消え、次の札では元に戻る
  // 音声のクレジットがあっても、下向きの印はクレジットにも残り秒数の合図にも重ならない
  await big.evaluate(() => {
    document.getElementById('prompt-text').textContent = 'ながいよみふだ '.repeat(24) + 'おしまい';
    document.getElementById('prompt-credit').textContent = 'VOICEVOX:春日部つむぎ';
  });
  await big.setViewportSize({ width: 960, height: 540 });
  await big.waitForTimeout(100);
  await big.setViewportSize({ width: 900, height: 500 });
  await big.waitForTimeout(300);
  const promptScroll = () =>
    big.evaluate(() => {
      const text = document.getElementById('prompt-text'),
        cue = document.getElementById('prompt-more'),
        box = document.querySelector('.yomi-front').getBoundingClientRect(),
        t = text.getBoundingClientRect(),
        c = cue?.getBoundingClientRect(),
        apart = (a, b) =>
          !a.width ||
          !a.height ||
          a.right <= b.left ||
          b.right <= a.left ||
          a.bottom <= b.top ||
          b.bottom <= a.top,
        timeout = document.getElementById('card-timeout');
      timeout.hidden = false;
      const tr = document.getElementById('card-timeout-text').getBoundingClientRect(),
        barH = timeout.querySelector('.card-timeout-bar').getBoundingClientRect().height;
      timeout.hidden = true;
      return {
        tab: text.getAttribute('tabindex'),
        scrolls:
          getComputedStyle(text).overflowY === 'auto' && text.scrollHeight > text.clientHeight,
        font: parseFloat(getComputedStyle(text).fontSize),
        // ぼかしは文の欄のマスクではなく、上に重ねたグラデーション（フォーカスの枠を消さない）
        fade:
          text.classList.contains('more') &&
          getComputedStyle(text).maskImage === 'none' &&
          getComputedStyle(text.parentElement, '::after').backgroundImage.includes('gradient'),
        // 印は文の欄の下（札の下の余白）に置き、下端の残り秒数の帯より上に収める
        cue:
          !!cue &&
          !cue.hidden &&
          getComputedStyle(cue).display !== 'none' &&
          c.width >= 16 &&
          c.top >= t.bottom - 0.5 &&
          c.bottom <= box.bottom - 3 - barH + 0.5 &&
          c.left >= box.left &&
          c.right <= box.right,
        clear: !!cue && apart(c, document.getElementById('prompt-credit').getBoundingClientRect()),
        clearOfTimeout: !!cue && apart(c, tr),
        icon: cue ? !cue.innerText.includes('expand_more') : null,
      };
    });
  for (const [width, height] of [
    [1024, 576],
    [960, 540],
    [900, 500],
  ]) {
    await big.setViewportSize({ width, height });
    await big.waitForTimeout(300);
    assert.deepEqual(
      await promptScroll(),
      {
        tab: '0',
        scrolls: true,
        font: 12,
        fade: true,
        cue: true,
        clear: true,
        clearOfTimeout: true,
        icon: true,
      },
      `${width}x${height}`,
    );
  }
  // キーボードで送れる文の欄に移ると、フォーカスの枠が見える（ぼかしで消えない）
  const outlineArea = () =>
    big.evaluate(() => {
      const t = document.getElementById('prompt-text').getBoundingClientRect();
      return { x: t.left - 6, y: t.bottom + 1, width: 40, height: 6 };
    });
  const unfocused = await big.screenshot({ clip: await outlineArea() });
  await big.locator('#players').focus();
  for (let i = 0; i < 40; i++) {
    await big.keyboard.press('Tab');
    if (await big.evaluate(() => document.activeElement?.id === 'prompt-text')) break;
  }
  assert.deepEqual(
    await big.evaluate(() => {
      const t = document.getElementById('prompt-text'),
        cs = getComputedStyle(t);
      return [
        document.activeElement === t && t.matches(':focus-visible'),
        cs.maskImage,
        cs.outlineStyle,
        parseFloat(cs.outlineWidth) > 0,
      ];
    }),
    [true, 'none', 'solid', true],
  );
  const focused = await big.screenshot({ clip: await outlineArea() });
  assert.ok(!focused.equals(unfocused), 'focus outline painted below the reading');
  await big.evaluate(() => document.activeElement.blur());
  await big.locator('#prompt-text').evaluate((e) => (e.scrollTop = e.scrollHeight));
  await big.waitForTimeout(100);
  assert.deepEqual(
    await big.evaluate(() => [
      document.getElementById('prompt-text').classList.contains('more'),
      document.getElementById('prompt-more').hidden,
    ]),
    [false, true],
  );
  {
    const now = await liveCard(bigBots[1]);
    bigBots[1].ws.send(
      JSON.stringify({
        type: 'tap',
        round: now.round,
        card: now.board.find((c) => now.prompt.text.startsWith(c.kana)).id,
      }),
    );
  }
  await big.waitForFunction(
    () => !document.getElementById('prompt-text').textContent.includes('おしまい'),
  );
  await big.locator('#yomi-flip:not(.is-back)').waitFor();
  await big.waitForTimeout(300);
  assert.deepEqual(
    await big.evaluate(() => {
      const text = document.getElementById('prompt-text'),
        cue = document.getElementById('prompt-more');
      return [
        text.getAttribute('tabindex'),
        text.scrollTop,
        text.classList.contains('more'),
        cue.hidden,
      ];
    }),
    [null, 0, false, true],
  );
  // 音声のクレジットと3行の知らせが重なっても、低い配信画面で文の欄に2行以上が見え、22字ほどの読み札は14px以上。
  // 残り秒数の合図が出ても文の大きさは変わらず、知らせが消えると大きさが戻る。
  // 高い画面ほど文が小さくなる段差を作らない（1024x576 は 1000x562 より小さくしない）
  const longNote =
    '主催者と同じ通信環境の人なので、退出させても同じ端末から再参加できます。必要なら招待URLを作り直してください';
  const readingState = () =>
    big.evaluate(() => {
      const t = document.getElementById('prompt-text'),
        cs = getComputedStyle(t);
      return {
        len: [...t.textContent].length,
        font: Math.round(parseFloat(cs.fontSize) * 10) / 10,
        // 高さの端数の丸めで1pxまでは欠けてよい（行の高さの上下のあきの中なので字は切れない）
        lines: Math.floor(((t.clientHeight + 1) / parseFloat(cs.lineHeight)) * 10) / 10,
        tab: t.getAttribute('tabindex'),
      };
    });
  // 残り秒数の合図は札の残り時間で出し入れされるので、測る間だけ出したままにする
  const withCountdown = async () => {
    await big.evaluate(() => {
      const box = document.getElementById('card-timeout');
      document.getElementById('card-timeout-text').textContent = 'あと5秒で次の札へ';
      box.hidden = false;
      Object.defineProperty(box, 'hidden', { configurable: true, get: () => false, set() {} });
    });
    await big.waitForTimeout(250);
    const shown = await readingState();
    await big.evaluate(() => {
      const box = document.getElementById('card-timeout');
      delete box.hidden;
      box.hidden = true;
    });
    await big.waitForTimeout(250);
    return shown;
  };
  const lowFonts = {};
  for (const [width, height] of [
    [900, 500],
    [960, 540],
    [1000, 562],
    [1024, 576],
  ]) {
    await big.evaluate(() => {
      document.getElementById('prompt-credit').textContent = 'VOICEVOX:春日部つむぎ';
    });
    await note('');
    await big.setViewportSize({ width, height });
    await big.waitForTimeout(300);
    const plain = await readingState();
    await note(longNote);
    await big.waitForTimeout(300);
    const noted = await readingState();
    const counting = await withCountdown();
    await note('');
    await big.waitForTimeout(300);
    // 知らせのあいだに詰めた順位表は次に画面の大きさが変わるまで詰めたままなので、戻った大きさは知らせの前以上
    const cleared = await readingState();
    lowFonts[width] = { plain: plain.font, noted: noted.font };
    assert.ok(
      noted.len >= 22 &&
        noted.lines >= 2 &&
        noted.font >= 14 &&
        counting.font === noted.font &&
        cleared.tab === null &&
        cleared.font >= plain.font - 0.5,
      `${width}x${height} ${JSON.stringify({ plain, noted, counting, cleared })}`,
    );
  }
  assert.ok(
    lowFonts[1024].plain >= lowFonts[1000].plain && lowFonts[1024].noted >= lowFonts[1000].noted,
    JSON.stringify(lowFonts),
  );
  // 知らせが出て送れる枠（12px）になった長めの読み札も、知らせが消えれば送れる枠をやめて大きく戻る
  const said45 =
    'あさの ひかりが まどから さして きょうも げんきに はいしん かいし みんな おはよう ございます';
  // （45字ほどの読み札は、知らせが出ても900x500で12px以上のまま入るので、900x480の75字ほどの読み札で確かめる）
  const said75 = said45 + ' きょうも よろしく おねがいします たのしもう';
  await big.setViewportSize({ width: 900, height: 480 });
  await big.evaluate((t) => {
    const text = document.getElementById('prompt-text');
    text.textContent = t;
    text.className = 'len-l';
  }, said75);
  await note(longNote);
  await big.waitForTimeout(300);
  const scrolled45 = await readingState();
  const counting45 = await withCountdown();
  await note('');
  await big.waitForTimeout(300);
  const cleared45 = await readingState();
  assert.ok(
    scrolled45.tab === '0' &&
      scrolled45.lines >= 2 &&
      counting45.font === scrolled45.font &&
      cleared45.tab === null &&
      cleared45.font >= 14,
    JSON.stringify({ scrolled45, counting45, cleared45 }),
  );
  await big.evaluate((t) => {
    document.getElementById('prompt-text').textContent = t;
  }, said45);
  // 高さの境（520px・720px）の上下で、高い画面の文は低い画面より小さくしない（0.5pxまで）
  const setCredit = (t) =>
    big.evaluate((t) => {
      document.getElementById('prompt-credit').textContent = t;
    }, t);
  const setReading = (t) =>
    big.evaluate((t) => {
      const text = document.getElementById('prompt-text'),
        n = [...t].length;
      text.textContent = t;
      text.className = n > 70 ? 'len-l' : n > 30 ? 'len-m' : '';
    }, t);
  // 順位表の詰め方は画面の大きさが変わったときに決め直すので、少し動かしてから測る
  const resizeTo = async (width, height) => {
    await big.setViewportSize({ width: width + 2, height });
    await big.waitForTimeout(150);
    await big.setViewportSize({ width, height });
    await big.waitForTimeout(300);
  };
  // 22字ほどの読み札（音声のクレジットと3行の知らせつき）でも、順位表を詰めるかどうかが変わる520pxの境で小さくしない
  const said22 = 'あかるたの よみふだ です たのしく あそぼう';
  for (const [width, low, high, noted, reading] of [
    [900, 519, 520, false],
    [1280, 719, 720, false],
    [1280, 719, 720, true],
    [1920, 719, 720, false],
    [1920, 719, 720, true],
    [900, 519, 520, true, said22],
  ]) {
    if (reading) await setReading(reading);
    await setCredit(noted ? 'VOICEVOX:春日部つむぎ' : '');
    await note(noted ? longNote : '');
    await resizeTo(width, low);
    const below = await readingState();
    await resizeTo(width, high);
    const above = await readingState();
    assert.ok(
      above.len >= 22 && above.font >= below.font - 0.5,
      `${width}x${low}/${high} note=${noted} ${JSON.stringify({ below, above })}`,
    );
  }
  // 高さ540pxの900px・960pxの窓でも、音声のクレジットと3行の知らせが出ている22字ほどの読み札は19.5px以上で2行以上
  for (const width of [900, 960]) {
    await resizeTo(width, 540);
    const state = await readingState();
    assert.ok(
      state.len >= 22 && state.font >= 19.5 && state.lines >= 2,
      `${width}x540 ${JSON.stringify(state)}`,
    );
  }
  // 低く横長の配信画面（1920x540 で3行の知らせ、1920x500）でも、順位表の12人全員が枠の中に見え（見ている人は送れない）、
  // 退出ボタンは重ならない。読み札の文も14px以上
  for (const [width, height, noted] of [
    [1920, 540, true],
    [1920, 500, false],
  ]) {
    await setCredit(noted ? 'VOICEVOX:春日部つむぎ' : '');
    await note(noted ? longNote : '');
    await resizeTo(width, height);
    const state = await readingState();
    assert.deepEqual(
      { ...(await rowsReachable()), kicks: await kicksBig(), font: state.font >= 14 },
      { fits: true, all: true, reach: true, n: 12, kicks: true, font: true },
      `${width}x${height} note=${noted} ${JSON.stringify(state)}`,
    );
  }
  // さらに低い窓（1280x500・1366x520・1920x500）で音声のクレジットと3行の知らせと45字ほどの読み札が出ていても、
  // 「もう一度聞く」を見た目だけ隠して12人全員の行を順位表の枠の中に見せる。読み札の文は12px以上で2行以上（または全文）見え、
  // 隠しても文の大きさは変わらない
  await setReading(said45);
  await setCredit('VOICEVOX:春日部つむぎ');
  await note(longNote);
  for (const [width, height] of [
    [1280, 500],
    [1366, 520],
    [1920, 500],
  ]) {
    // 札は時間で進むことがあるので、測る前に読み札を置き直して合わせ直す
    let state;
    for (let i = 0; i < 4; i++) {
      await big.locator('#yomi-flip:not(.is-back)').waitFor();
      await setReading(said45);
      await resizeTo(width, height);
      state = await readingState();
      if (state.len > 40) break;
    }
    const shown = await big.evaluate(() => {
      const list = document.getElementById('players'),
        box = list.getBoundingClientRect(),
        replay = document.getElementById('replay'),
        game = document.getElementById('game'),
        t = document.getElementById('prompt-text'),
        // 読み札の文の大きさは札の欄の大きさで決まるので、隠す前と札の欄の大きさを比べる
        font = () => [t.closest('.yomi-front').getBoundingClientRect().height, t.clientHeight],
        snug = font();
      // 順位表の広げ方を外して測り、元に戻す
      game.classList.remove('snug');
      const { marginTop, minHeight } = list.style;
      list.style.marginTop = list.style.minHeight = '';
      const before = font();
      list.style.marginTop = marginTop;
      list.style.minHeight = minHeight;
      game.classList.add('snug');
      return {
        n: list.children.length,
        inside: [...list.children].every((e) => {
          const r = e.getBoundingClientRect();
          return r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5 && r.bottom <= innerHeight;
        }),
        replayHidden: getComputedStyle(replay).visibility === 'hidden',
        same: Math.abs(snug[0] - before[0]) < 0.5 && snug[1] === before[1],
      };
    });
    assert.ok(
      shown.n === 12 &&
        shown.inside &&
        shown.replayHidden &&
        shown.same &&
        state.len > 40 &&
        state.font >= 12 &&
        // 2行目は行の上下のあきの中で1pxほど欠けることがある（字は切れない）
        state.lines >= 1.9,
      `${width}x${height} ${JSON.stringify({ shown, state })}`,
    );
  }
  const rowsInside = () =>
    big.evaluate(() => {
      const list = document.getElementById('players'),
        box = list.getBoundingClientRect();
      return {
        n: list.children.length,
        inside: [...list.children].every((e) => {
          const r = e.getBoundingClientRect();
          return r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5 && r.bottom <= innerHeight;
        }),
        replay: getComputedStyle(document.getElementById('replay')).visibility,
        snug: document.getElementById('game').classList.contains('snug'),
      };
    });
  // 端数で1px余るだけの高さ（1280x520）では「もう一度聞く」を隠さず、余りを順位表の上の余白で吸収して全員の行を枠の中に見せる
  let edge;
  for (let i = 0; i < 4; i++) {
    await big.locator('#yomi-flip:not(.is-back)').waitFor();
    await setReading(said45);
    await resizeTo(1280, 520);
    edge = await rowsInside();
    if ((await readingState()).len > 40) break;
  }
  assert.deepEqual(edge, { n: 12, inside: true, replay: 'visible', snug: false }, '1280x520');
  // マウスで「もう一度聞く」を押して焦点が残ったあとに知らせが出ても、隠して全員の行を見せる
  await note('');
  await resizeTo(1280, 500);
  await big.locator('#replay').click();
  await note(longNote);
  let clicked;
  for (let i = 0; i < 4; i++) {
    await big.waitForTimeout(300);
    clicked = await rowsInside();
    if (clicked.inside) break;
    await big.locator('#yomi-flip:not(.is-back)').waitFor();
    await setReading(said45);
  }
  assert.deepEqual(clicked, { n: 12, inside: true, replay: 'hidden', snug: true }, 'mouse focus');
  // 高さに余裕があれば「もう一度聞く」は隠さない
  await resizeTo(1280, 720);
  assert.equal(
    await big.evaluate(() => getComputedStyle(document.getElementById('replay')).visibility),
    'visible',
  );
  await note('');
  // 札ごとに読み札の長さが変わっても、順位表の位置と詰め方（行の高さ）は変わらない
  for (const [width, height] of [
    [1280, 720],
    [1920, 1080],
  ])
    for (const credit of ['', 'VOICEVOX:春日部つむぎ']) {
      await setCredit(credit);
      await resizeTo(width, height);
      const seen = new Set();
      for (const len of [12, 27, 41, 53, 19]) {
        await big.locator('#yomi-flip:not(.is-back)').waitFor();
        await setReading([...said45.repeat(2)].slice(0, len).join(''));
        await big.evaluate(() => document.fonts.dispatchEvent(new Event('loadingdone')));
        await big.waitForTimeout(200);
        seen.add(
          await big.evaluate(() => {
            const list = document.getElementById('players');
            return `${Math.round(list.getBoundingClientRect().top)} ${list.className} ${Math.round(list.children[0].getBoundingClientRect().height * 10)}`;
          }),
        );
      }
      assert.equal(seen.size, 1, `${width}x${height} credit=${!!credit} ${[...seen]}`);
    }
  // 順位表が入りきらない低い窓（1920x440、音声のクレジットと3行の知らせが出ている1280x515）でも、短い札と長い札とで
  // 順位表の位置と「もう一度聞く」を隠すかどうかは変わらない（隠すかどうかを札の文の長さで変えない）
  for (const [width, height, noted] of [
    [1920, 440, false],
    [1280, 515, true],
  ]) {
    await setCredit(noted ? 'VOICEVOX:春日部つむぎ' : '');
    await note(noted ? longNote : '');
    await resizeTo(width, height);
    const seen = {};
    for (const len of [10, 100]) {
      const reading = [...said45.repeat(3)].slice(0, len).join('');
      for (let i = 0; i < 4; i++) {
        await big.locator('#yomi-flip:not(.is-back)').waitFor();
        await setReading(reading);
        await big.evaluate(() => document.fonts.dispatchEvent(new Event('loadingdone')));
        await big.waitForTimeout(200);
        const state = await big.evaluate(() => {
          const list = document.getElementById('players');
          return {
            text: document.getElementById('prompt-text').textContent,
            top: Math.round(list.getBoundingClientRect().top),
            snug: document.getElementById('game').classList.contains('snug'),
            replay: getComputedStyle(document.getElementById('replay')).visibility,
          };
        });
        seen[len] = { top: state.top, snug: state.snug, replay: state.replay };
        if (state.text === reading) break;
      }
    }
    assert.deepEqual(seen[100], seen[10], `${width}x${height} note=${noted}`);
    // はかり直しても（窓の大きさが変わっても）、読み札の文の中で選んだ範囲は外れない
    assert.deepEqual(
      await big.evaluate(() => {
        const text = document.getElementById('prompt-text'),
          range = document.createRange(),
          sel = getSelection();
        range.setStart(text.firstChild, 4);
        range.setEnd(text.firstChild, 20);
        sel.removeAllRanges();
        sel.addRange(range);
        const before = sel.toString();
        dispatchEvent(new Event('resize'));
        const after = [
          document.getElementById('game').classList.contains('snug'),
          sel.toString() === before,
          sel.anchorNode === text.firstChild,
          sel.anchorOffset,
          sel.focusOffset,
        ];
        sel.removeAllRanges();
        return after;
      }),
      [true, true, true, 4, 20],
      `${width}x${height} note=${noted}`,
    );
  }
  await note('');
  await setCredit('');
  // 対戦中の見出し（読み札）は、札の文の長さによらず見た目だけ外す（札ごとに出たり消えたりしない）。
  // 読み上げには残る
  await setCredit('');
  await note('');
  for (const reading of ['あさひが のぼる うみの まち', 'あさひが のぼる うみの まちで あそぼう']) {
    await setReading(reading);
    await resizeTo(1280, 720);
    assert.deepEqual(
      await big.evaluate(() => {
        const label = document.getElementById('prompt-label'),
          r = label.getBoundingClientRect();
        return [
          label.textContent,
          getComputedStyle(label).display !== 'none' && !label.closest('[aria-hidden="true"]'),
          r.width <= 1 && r.height <= 1,
        ];
      }),
      ['読み札', true, true],
      reading,
    );
  }
  await setReading(said45);
  // 横長で低い配信画面（1920x720）でも、音声のクレジットと3行の知らせが出ていて文が2行以上見え、
  // 続きの下向きの印はクレジットにも文にも重ならない
  const boxes = () =>
    big.evaluate(() => {
      const rect = (e) => {
          if (!e || e.hidden) return null;
          const b = e.getBoundingClientRect();
          return [b.left, b.top, b.right, b.bottom];
        },
        r = (id) => rect(document.getElementById(id)),
        box = document.getElementById('prompt-text').closest('.yomi-front');
      return {
        box: rect(box),
        text: r('prompt-text'),
        credit: r('prompt-credit'),
        cue: r('prompt-more'),
        countdown: r('card-timeout-text'),
        boxFits: box.scrollHeight <= box.clientHeight + 1,
      };
    });
  const overlaps = (a, b) =>
    !!a && !!b && a[0] < b[2] - 0.5 && b[0] < a[2] - 0.5 && a[1] < b[3] - 0.5 && b[1] < a[3] - 0.5;
  for (const reading of [said45, 'ながいよみふだ '.repeat(24) + 'おしまい']) {
    await setReading(reading);
    await setCredit('VOICEVOX:春日部つむぎ');
    await note(longNote);
    await resizeTo(1920, 720);
    const state = await readingState(),
      g = await boxes();
    assert.ok(
      state.lines >= 2 &&
        g.boxFits &&
        g.credit[3] <= g.box[3] &&
        !overlaps(g.cue, g.credit) &&
        !overlaps(g.cue, g.text) &&
        !overlaps(g.credit, g.text),
      `1920x720 ${state.len} ${JSON.stringify({ state, g })}`,
    );
  }
  await note('');
  // スマホを縦にした通常の画面でも、200字ほどの読み札と音声のクレジットが札に収まり、
  // 残り秒数の合図は文に重ならず、文は全部見えるか送れる枠になる
  await setReading('ながいよみふだ '.repeat(30).slice(0, 200));
  await setCredit('VOICEVOX:春日部つむぎ');
  await resizeTo(360, 560);
  await big.evaluate(() => {
    const box = document.getElementById('card-timeout');
    document.getElementById('card-timeout-text').textContent = 'あと5秒で次の札へ';
    box.hidden = false;
    Object.defineProperty(box, 'hidden', { configurable: true, get: () => false, set() {} });
  });
  await big.waitForTimeout(300);
  {
    const g = await boxes(),
      state = await readingState(),
      text = await big.evaluate(() => {
        const t = document.getElementById('prompt-text');
        return {
          stream: document.body.classList.contains('stream-mode'),
          all: t.scrollHeight <= t.clientHeight + 1,
          scrolls: t.getAttribute('tabindex') === '0' && t.scrollHeight > t.clientHeight + 1,
        };
      });
    assert.ok(
      !text.stream &&
        (text.all || text.scrolls) &&
        state.lines >= 2 &&
        g.boxFits &&
        g.credit[1] >= g.box[1] &&
        g.credit[3] <= g.box[3] &&
        !overlaps(g.countdown, g.text) &&
        !overlaps(g.countdown, g.credit) &&
        !overlaps(g.cue, g.credit),
      `360x560 ${JSON.stringify({ state, text, g })}`,
    );
  }
  // 細く低い縦の画面（320x454）で100字ほどの読み札が送れる枠になっても、続きの下向きの印は残り秒数の合図に重ならない
  await setReading('ながいよみふだ '.repeat(13).slice(0, 100));
  await resizeTo(320, 454);
  await big.evaluate(() => document.getElementById('board').scrollIntoView({ block: 'center' }));
  await big.waitForTimeout(200);
  {
    const g = await boxes();
    assert.ok(g.countdown && !overlaps(g.cue, g.countdown), `320x454 ${JSON.stringify(g)}`);
  }
  await big.evaluate(() => {
    const box = document.getElementById('card-timeout');
    delete box.hidden;
    box.hidden = true;
  });
  await setReading(said45);
  await big.evaluate(() => {
    document.getElementById('prompt-credit').textContent = '';
  });
  await big.setViewportSize({ width: 1280, height: 720 });
  await big.waitForTimeout(200);
  // 退出ボタンにフォーカスがあるまま順位表が描き直されても、同じ人のボタンに残る
  const kickFor = big.locator('#players .kick').first();
  const kickId = await kickFor.evaluate((e) => e.closest('.player').dataset.id);
  await kickFor.focus();
  const now = await liveCard(bigBots[0]);
  bigBots[0].ws.send(
    JSON.stringify({
      type: 'tap',
      round: now.round,
      card: now.board.find((c) => now.prompt.text.startsWith(c.kana)).id,
    }),
  );
  await big.waitForFunction(
    () =>
      [...document.querySelectorAll('#players .score')].filter((e) => e.textContent === '1枚')
        .length === 2,
  );
  assert.equal(
    await big.evaluate(() =>
      document.activeElement.classList.contains('kick')
        ? document.activeElement.closest('.player').dataset.id
        : document.activeElement.tagName,
    ),
    kickId,
  );
  // 退出させたあとは、同じ位置の行の退出ボタンへ移る
  await big.locator('#players .kick').nth(1).click();
  await big.waitForFunction(() => document.querySelectorAll('#players .player').length === 11);
  assert.equal(await big.evaluate(() => document.activeElement.classList.contains('kick')), true);
  await big.setViewportSize({ width: 900, height: 600 });
  await big.waitForTimeout(300);
  assert.deepEqual(await rowsReachable(), { fits: true, all: true, reach: true, n: 11 });
  assert.ok((await bigLayout()).font >= 20);
  // アイコンのフォントがなくても、お手つき・切断の印は短い文字で、得点に重ならない
  // 退出させた人には状態が届かなくなるので、最新の人数（11人）を受け取っている人だけを使う
  const alive = bigBots.filter((b) => b.states.at(-1)?.players.length === 11);
  const missed = await liveCard(alive[1]);
  alive[1].ws.send(
    JSON.stringify({
      type: 'tap',
      round: missed.round,
      card: missed.board.find(
        (c) => !missed.prompt.text.startsWith(c.kana) && !missed.taken?.includes(c.id),
      ).id,
    }),
  );
  alive.at(-1).ws.close();
  await big.locator('#players .lock-mark').waitFor();
  await big.locator('#players .offline-mark').waitFor();
  // 2列の900pxでは印を色の帯に重ね、主催者の印は見た目だけ外して、名前を3文字（36px）以上見せる
  assert.deepEqual(
    await big.evaluate(() =>
      [...document.querySelectorAll('#players :is(.lock-mark, .offline-mark)')].map((m) => {
        const r = m.getBoundingClientRect(),
          row = m.closest('.player'),
          name = row.querySelector('.pname'),
          score = row.querySelector('.score').getBoundingClientRect();
        return [
          r.width > 0 &&
            r.right <= score.left + 0.5 &&
            r.right <= name.getBoundingClientRect().left + 0.5,
          name.scrollWidth <= name.clientWidth + 1 || name.clientWidth >= 36,
        ];
      }),
    ),
    [
      [true, true],
      [true, true],
    ],
  );
  assert.deepEqual(
    await big.evaluate(() => {
      const crown = document.querySelector('#players .crown'),
        name = crown.closest('.pname');
      return [
        crown.getBoundingClientRect().width <= 1,
        name.textContent.startsWith('♛'),
        name.clientWidth >= 36,
      ];
    }),
    [true, true, true],
  );
  // 通常画面でも札が多いときは列を増やし、札の欄がおよそ1画面に収まる
  await big.setViewportSize({ width: 1280, height: 720 });
  await big.locator('#stream-toggle').click();
  await big.waitForFunction(() => !document.body.classList.contains('stream-mode'));
  assert.ok(
    await big.evaluate(() => {
      const b = document.getElementById('board').getBoundingClientRect();
      return b.height <= innerHeight && document.querySelector('#board button').offsetWidth >= 64;
    }),
  );
  // 折り返せない長い名前（絵文字をつないだもの）でも、結果や参加者の欄が画面を横にはみ出さない
  const chain = Array(33).fill('👨').join('\u200D');
  await big.setViewportSize({ width: 320, height: 640 });
  await big.evaluate((t) => {
    for (const e of document.querySelectorAll('#players .pname')) e.textContent = t;
  }, chain);
  assert.ok(await big.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await big.locator('#end-game').click();
  await big.locator('#results').waitFor({ state: 'visible' });
  for (const w of [320, 390, 1280]) {
    await big.setViewportSize({ width: w, height: 800 });
    await big.evaluate((t) => {
      for (const e of document.querySelectorAll('.rank-name, .win-name')) e.textContent = t;
    }, chain);
    assert.ok(
      await big.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      String(w),
    );
  }
  for (const b of bigBots) if (b.ws.readyState === 1) b.ws.close();
  // 70字の読み札でも、札46枚・12人の720pで文字を小さくしすぎない（入るいちばん大きい大きさ）
  const longRoom = await (
    await api('/api/rooms', {
      method: 'POST',
      data: {
        cards: bigCards.map((c) => ({ ...c, text: c.text.padEnd(70, 'ながいよみふだ') })),
        rules: { mode: 'all', memorizeSeconds: 0 },
      },
    })
  ).json();
  await big.goto(`${base}/?room=${longRoom.id}&view=stream`);
  await big.locator('#login').click();
  await big.getByText('テスト利用者', { exact: true }).waitFor();
  await big.locator('#player-name').fill('はいしんしゃ');
  await big.locator('#join-room').click();
  await big.locator('#start-game').waitFor({ state: 'visible' });
  if (!(await big.evaluate(() => document.body.classList.contains('stream-mode'))))
    await big.locator('#stream-toggle').click();
  const longBots = [];
  await joinBots(longRoom.id, 11, longBots);
  await big.locator('#players .player').nth(11).waitFor();
  await big.locator('#start-game').click();
  await big.locator('#yomi-flip:not(.is-back)').waitFor();
  await big.waitForTimeout(300);
  const long = await big.evaluate(() => {
    const box = document.querySelector('.yomi-front'),
      text = document.getElementById('prompt-text');
    return {
      len: [...text.textContent].length,
      font: parseFloat(getComputedStyle(text).fontSize),
      fits: box.scrollHeight <= box.clientHeight + 1,
    };
  });
  assert.ok(long.len === 70 && long.font >= 18 && long.fits, JSON.stringify(long));
  for (const b of longBots) b.ws.close();
  checks++;
  // 主催者と同じ通信環境の人を退出させたときの知らせは、札や配信画面に重ならない行に出て、8秒で消える
  // 横向きの確認も兼ねて、200字の読み札と音声のクレジットをつけた札にする
  const wav = Buffer.alloc(100);
  wav.write('RIFF');
  wav.write('WAVE', 8);
  const audio = (await (await api('/api/upload/audio', { method: 'POST', raw: wav })).json()).url;
  const smallRoom = await (
    await api('/api/rooms', {
      method: 'POST',
      data: {
        cards: bigCards.slice(0, 10).map((c) => ({
          ...c,
          text: c.text.padEnd(200, 'ながいよみふだ'),
          audio,
          credit: 'VOICEVOX:ずんだもん',
        })),
        rules: { mode: 'all', memorizeSeconds: 0 },
      },
    })
  ).json();
  const small = await page();
  await small.setViewportSize({ width: 1280, height: 720 });
  await small.goto(`${base}/?room=${smallRoom.id}&view=stream`);
  await small.locator('#login').click();
  await small.getByText('テスト利用者', { exact: true }).waitFor();
  await small.locator('#player-name').fill('はいしんしゃ');
  await small.locator('#join-room').click();
  await small.locator('#start-game').waitFor({ state: 'visible' });
  if (!(await small.evaluate(() => document.body.classList.contains('stream-mode'))))
    await small.locator('#stream-toggle').click();
  const smallBots = [],
    otherStates = [];
  for (const ip of ['127.0.0.1', '198.51.100.7']) {
    const j = await (
      await api(`/api/rooms/${smallRoom.id}/join`, {
        method: 'POST',
        data: { name: 'おなじWiFi' },
        user: null,
        headers: { 'CF-Connecting-IP': ip },
      })
    ).json();
    const r = await mf.dispatchFetch(
      `https://karta.test/api/rooms/${smallRoom.id}/ws?ticket=${j.ticket}`,
      { headers: { Upgrade: 'websocket' } },
    );
    r.webSocket.accept();
    if (ip !== '127.0.0.1')
      r.webSocket.addEventListener('message', (e) => {
        const m = JSON.parse(e.data);
        if (m.type === 'state') otherStates.push(m);
      });
    smallBots.push(r.webSocket);
  }
  await small.locator('#players .player').nth(2).waitFor();
  // 札が少ない配信画面の順位表：名前の欄は900pxで3文字、1280pxで6文字、1920pxで9文字ぶん以上（主催者と参加者の画面）
  const viewer = await page();
  await viewer.goto(`${base}/?room=${smallRoom.id}&view=stream`);
  await viewer.locator('#player-name').fill('さんかしゃのなまえ');
  await viewer.locator('#join-room').click();
  await viewer.locator('#players .player').nth(3).waitFor();
  await small.locator('#players .player').nth(3).waitFor();
  const nameRoom = (p) =>
    p.evaluate(() =>
      Math.min(
        ...[...document.querySelectorAll('#players .player')].map((row) => {
          const cell = row.querySelector('.player-name').getBoundingClientRect().width;
          return cell / parseFloat(getComputedStyle(row.querySelector('.pname')).fontSize);
        }),
      ),
    );
  for (const [width, height, ems] of [
    [900, 600, 3],
    [1280, 720, 6],
    [1920, 1080, 9],
  ])
    for (const p of [small, viewer]) {
      await p.setViewportSize({ width, height });
      if (!(await p.evaluate(() => document.body.classList.contains('stream-mode'))))
        await p.locator('#stream-toggle').click();
      await p.waitForTimeout(200);
      const room = await nameRoom(p);
      assert.ok(room >= ems, `${width}x${height} ${room.toFixed(2)}em`);
      // 主催者の名前（6文字）は1280px以上なら省略されない
      if (width >= 1280)
        assert.equal(
          await p.evaluate(() => {
            const n = document.querySelector('#players .crown').closest('.pname');
            return n.scrollHeight <= n.clientHeight + 1 && n.scrollWidth <= n.clientWidth + 1;
          }),
          true,
        );
    }
  await viewer.close();
  await small.setViewportSize({ width: 1280, height: 720 });
  await small.waitForTimeout(200);
  await small.locator('#start-game').click();
  await small.locator('#yomi-flip:not(.is-back)').waitFor();
  // 本物のお手つきの知らせは短い知らせ（.brief）、そのあとの主催者あての知らせ（同じ通信環境の人の退出）は .brief を外す
  const smallSaid = await small.locator('#prompt-text').innerText();
  const smallMiss = bigCards.slice(0, 10).find((c) => !smallSaid.startsWith(c.kana)).kana;
  await small.getByRole('button', { name: smallMiss + 'の札', exact: true }).click();
  await small.locator('#game-message.brief').filter({ hasText: 'お手つき' }).waitFor();
  await small.locator('#players .kick').first().click();
  await small.locator('#game-message').filter({ hasText: '通信環境' }).waitFor();
  assert.equal(
    await small.evaluate(() => document.getElementById('game-message').classList.contains('brief')),
    false,
  );
  assert.deepEqual(
    await small.evaluate(() => {
      const m = document.getElementById('game-message').getBoundingClientRect();
      return [
        document.getElementById('notice-text').textContent,
        [...document.querySelectorAll('#board button')].some((b) => {
          const q = b.getBoundingClientRect();
          return q.left < m.right && m.left < q.right && q.top < m.bottom && m.top < q.bottom;
        }),
      ];
    }),
    ['', false],
  );
  // すぐ次の札に進んでも（ほかの人が札をとっても）、知らせは8秒たつまで残る
  const noteAt = Date.now(),
    cur = otherStates.at(-1);
  smallBots[1].send(
    JSON.stringify({
      type: 'tap',
      round: cur.round,
      card: cur.board.find((c) => cur.prompt.text.startsWith(c.kana)).id,
    }),
  );
  await small.waitForFunction(
    (r) => document.querySelector('#board button.taken, #board button.took') && r,
    cur.round,
  );
  await small.waitForTimeout(3500);
  assert.match(await small.locator('#game-message').innerText(), /通信環境/);
  await small.waitForFunction(() => !document.getElementById('game-message').textContent, null, {
    timeout: 10000,
  });
  assert.ok(Date.now() - noteAt >= 7000, String(Date.now() - noteAt));
  // スマホを横にしたとき：貼りついた読み札の下に札が1列まるごと見え、もう一度聞くボタンも見える。
  // 200字の読み札も全文が読め（入らなければ文の欄を送れる）、次の札への合図の欄と重ならない。音声のクレジットも出す
  await small.locator('#stream-toggle').click();
  await small.waitForFunction(() => !document.body.classList.contains('stream-mode'));
  for (const [width, height] of [
    [740, 360],
    [568, 320],
    [800, 360],
    [844, 390],
    [932, 430],
    [960, 360],
  ]) {
    await small.setViewportSize({ width, height });
    await small.waitForTimeout(200);
    await small
      .locator('#board button')
      .first()
      .evaluate((b) => b.scrollIntoView({ block: 'start' }));
    await small.waitForTimeout(200);
    const row = await small.evaluate(() => {
      const y = document.querySelector('.yomi').getBoundingClientRect(),
        c = document.querySelector('#board button').getBoundingClientRect();
      return { yomiBottom: y.bottom, top: c.top, bottom: c.bottom, vh: innerHeight };
    });
    assert.ok(
      row.top >= row.yomiBottom - 1 && row.bottom <= row.vh + 1,
      `${width}x${height} ${JSON.stringify(row)}`,
    );
    const card = await small.evaluate(() => {
      const front = document.querySelector('.yomi-front'),
        f = front.getBoundingClientRect(),
        text = document.getElementById('prompt-text'),
        t = text.getBoundingClientRect(),
        credit = document.getElementById('prompt-credit'),
        c = credit.getBoundingClientRect(),
        replay = document.getElementById('replay').getBoundingClientRect(),
        cueTop = f.bottom - parseFloat(getComputedStyle(front).paddingBottom);
      return {
        replay: replay.top >= 0 && replay.bottom <= innerHeight,
        credit: [credit.textContent, c.height > 0 && c.bottom <= cueTop + 1],
        creditFont: parseFloat(getComputedStyle(credit).fontSize),
        readable: text.scrollHeight <= text.clientHeight + 1 || text.tabIndex === 0,
        clearOfCue: t.bottom <= cueTop + 1,
      };
    });
    assert.deepEqual(
      { ...card, creditFont: card.creditFont >= 10 },
      {
        replay: true,
        credit: ['VOICEVOX:ずんだもん', true],
        creditFont: true,
        readable: true,
        clearOfCue: true,
      },
      `${width}x${height}`,
    );
  }
  for (const ws of smallBots) if (ws.readyState === 1) ws.close();
  checks++;
  // 札5枚・12人の待機中（期限の知らせあり）でも、900x500と960x540の主催者の画面で全員の行が入り、
  // 名前の欄は4文字ぶん以上（2列で名前が2文字ほどになり、退出させる人が分からなくならない）
  const crowdRoom = await (
    await api('/api/rooms', {
      method: 'POST',
      data: { cards: bigCards.slice(0, 5), rules: { mode: 'all', memorizeSeconds: 0 }, ttl: 300 },
    })
  ).json();
  const crowd = await page();
  await crowd.setViewportSize({ width: 960, height: 540 });
  await crowd.goto(`${base}/?room=${crowdRoom.id}&view=stream`);
  await crowd.locator('#login').click();
  await crowd.getByText('テスト利用者', { exact: true }).waitFor();
  await crowd.locator('#player-name').fill('はいしんしゃ');
  await crowd.locator('#join-room').click();
  await crowd.locator('#start-game').waitFor({ state: 'visible' });
  if (!(await crowd.evaluate(() => document.body.classList.contains('stream-mode'))))
    await crowd.locator('#stream-toggle').click();
  const crowdBots = [];
  await joinBots(crowdRoom.id, 11, crowdBots);
  await crowd.locator('#players .player').nth(11).waitFor();
  await crowd.locator('#expiry-hint').filter({ hasText: '招待URLの期限' }).waitFor();
  for (const [width, height] of [
    [900, 500],
    [960, 540],
  ]) {
    await crowd.setViewportSize({ width, height });
    await crowd.waitForTimeout(200);
    const lobby = await crowd.evaluate(() => {
      const list = document.getElementById('players'),
        box = list.getBoundingClientRect(),
        rows = [...list.children];
      return {
        n: rows.length,
        hint: document.getElementById('expiry-hint').getClientRects().length > 0,
        all:
          list.scrollHeight <= list.clientHeight + 1 &&
          rows.every((e) => {
            const r = e.getBoundingClientRect();
            return r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && r.bottom <= innerHeight;
          }),
        ems:
          Math.min(
            ...rows.map(
              (row) =>
                row.querySelector('.player-name').getBoundingClientRect().width /
                parseFloat(getComputedStyle(row.querySelector('.pname')).fontSize),
            ),
          ) >= 4,
      };
    });
    assert.deepEqual(lobby, { n: 12, hint: true, all: true, ems: true }, `${width}x${height}`);
  }
  for (const b of crowdBots) b.ws.close();
  await crowd.close();
  // 低い配信画面（960x540）・札10枚・長い名前の8人でも、待機中と対戦中の両方で全員の行が順位表の枠に入る。
  // 主催者の画面と参加者の画面の両方。1280x720では名前の2行の折り返しを保つ
  const shortRoom = await (
    await api('/api/rooms', {
      method: 'POST',
      data: { cards: bigCards.slice(0, 10), rules: { mode: 'all', memorizeSeconds: 0 }, ttl: 300 },
    })
  ).json();
  const shortHost = await page();
  // 招待URLの期限を短く見せかけるため、届いた状態の expiresAt だけを書き換えられるようにする
  await shortHost.addInitScript(() => {
    const data = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data');
    Object.defineProperty(MessageEvent.prototype, 'data', {
      get() {
        const d = data.get.call(this);
        if (!window.__expiresIn || typeof d !== 'string' || !d.includes('"state"')) return d;
        const b = JSON.parse(d);
        window.__expiresAt ??= b.serverNow + window.__expiresIn;
        return JSON.stringify({ ...b, expiresAt: window.__expiresAt });
      },
    });
  });
  await shortHost.setViewportSize({ width: 960, height: 540 });
  await shortHost.goto(`${base}/?room=${shortRoom.id}&view=stream`);
  await shortHost.locator('#login').click();
  await shortHost.getByText('テスト利用者', { exact: true }).waitFor();
  await shortHost.locator('#player-name').fill('はいしんしゃ');
  await shortHost.locator('#join-room').click();
  await shortHost.locator('#start-game').waitFor({ state: 'visible' });
  if (!(await shortHost.evaluate(() => document.body.classList.contains('stream-mode'))))
    await shortHost.locator('#stream-toggle').click();
  // 待機中に期限まで10分を切っているときは、スタートの近くに知らせる（スタートの説明にもなる）
  await shortHost.locator('#expiry-hint').filter({ hasText: '招待URLの期限まであと5分' }).waitFor();
  assert.equal(
    await shortHost.evaluate(() =>
      document.getElementById('start-game').getAttribute('aria-describedby'),
    ),
    'expiry-hint',
  );
  const shortBots = [];
  for (const name of [
    'ゲーム実況のみっちゃん',
    'あいうえおかきくけこさしすせそたちつてと',
    'ABCDEFGHIJKLMNOPQRST',
    '山田花子（配信見てます）',
    'ゆうたのおとうさん',
    'はなこちゃんです',
  ]) {
    const j = await (
      await api(`/api/rooms/${shortRoom.id}/join`, { method: 'POST', data: { name }, user: null })
    ).json();
    const r = await mf.dispatchFetch(
      `https://karta.test/api/rooms/${shortRoom.id}/ws?ticket=${j.ticket}`,
      { headers: { Upgrade: 'websocket' } },
    );
    r.webSocket.accept();
    shortBots.push(r.webSocket);
  }
  const shortGuest = await page();
  await shortGuest.setViewportSize({ width: 960, height: 540 });
  await shortGuest.goto(`${base}/?room=${shortRoom.id}&view=stream`);
  await shortGuest.locator('#player-name').fill('みているひとのなまえ');
  await shortGuest.locator('#join-room').click();
  for (const p of [shortHost, shortGuest]) await p.locator('#players .player').nth(7).waitFor();
  const allRows = (p) =>
    p.evaluate(() => {
      const list = document.getElementById('players'),
        box = list.getBoundingClientRect();
      return {
        n: list.children.length,
        all: [...list.children].every((e) => {
          const r = e.getBoundingClientRect();
          return r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && r.bottom <= innerHeight + 1;
        }),
        scroll: list.scrollHeight <= list.clientHeight + 1,
      };
    });
  for (const p of [shortHost, shortGuest]) {
    if (!(await p.evaluate(() => document.body.classList.contains('stream-mode'))))
      await p.locator('#stream-toggle').click();
    await p.waitForTimeout(200);
    assert.deepEqual(await allRows(p), { n: 8, all: true, scroll: true }, 'lobby 960x540');
  }
  // 対戦中は、期限が2分を切ったら文言の行で知らせ、残り時間を出す（ここでは期限を90秒後に見せかける）
  await shortHost.evaluate(() => (window.__expiresIn = 90000));
  await shortHost.locator('#start-game').click();
  await shortHost.locator('#yomi-flip:not(.is-back)').waitFor();
  await shortHost
    .locator('#game-message')
    .filter({ hasText: '招待URLの期限まであと2分です。期限になると対戦が終わります' })
    .waitFor();
  assert.match(await shortHost.locator('#timer').textContent(), /^[01]:\d\d$/);
  assert.equal(await shortHost.locator('#expiry-hint').isHidden(), true);
  await shortGuest.locator('#yomi-flip:not(.is-back)').waitFor();
  for (const p of [shortHost, shortGuest]) {
    await p.waitForTimeout(200);
    assert.deepEqual(await allRows(p), { n: 8, all: true, scroll: true }, 'play 960x540');
  }
  // 1280x720では名前を1行に詰めず、2行まで折り返す
  for (const p of [shortHost, shortGuest]) {
    await p.setViewportSize({ width: 1280, height: 720 });
    await p.waitForTimeout(200);
    assert.deepEqual(
      await p.evaluate(() => {
        const list = document.getElementById('players');
        return [list.dataset.count, list.classList.contains('one-line')];
      }),
      ['', false],
    );
    assert.deepEqual(await allRows(p), { n: 8, all: true, scroll: true }, 'play 1280x720');
  }
  // Webフォントが読み込まれて文字の幅が変わったら、読み札を合わせ直す（文字幅を広げて読み込み完了を送る）
  await shortGuest.evaluate(() => {
    const s = document.createElement('style');
    s.textContent = '#prompt-text { letter-spacing: 0.6em; }';
    document.head.append(s);
    document.fonts.dispatchEvent(new Event('loadingdone'));
  });
  await shortGuest.waitForTimeout(100);
  assert.equal(
    await shortGuest.evaluate(() => {
      const f = document.querySelector('.yomi-front'),
        t = document.getElementById('prompt-text');
      return f.scrollHeight <= f.clientHeight + 1 && t.scrollHeight <= t.clientHeight + 1;
    }),
    true,
  );
  for (const ws of shortBots) if (ws.readyState === 1) ws.close();
  await shortGuest.close();
  await shortHost.close();
  checks++;
  // ブラウザ由来の英語の例外が画面に出ない：マイク拒否・再生失敗・コピー失敗・想定外の例外
  const errs = await page();
  await errs.addInitScript(() => {
    const denied = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: denied },
      configurable: true,
    });
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: denied },
      configurable: true,
    });
  });
  await errs.goto(base);
  await errs.locator('#login').click();
  await errs.getByText('テスト利用者', { exact: true }).waitFor();
  const noticeText = () => errs.locator('#notice-text');
  await errs.getByText('この札の音声を設定する').click();
  await errs.locator('#record').click();
  await errs
    .locator('#notice-text')
    .filter({ hasText: 'マイクを使えません。ブラウザのマイクの許可と接続を確認してください' })
    .waitFor();
  assert.ok(!(await noticeText().innerText()).includes('Permission'));
  await errs.locator('#audio-file').setInputFiles({
    name: 'broken.mp3',
    mimeType: 'audio/mpeg',
    buffer: Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 7)]),
  });
  await errs.locator('#audio-state').filter({ hasNotText: '個別音声なし' }).waitFor();
  await errs.locator('#audio-preview').click();
  await errs.locator('#notice-text').filter({ hasText: '音声を再生できませんでした' }).waitFor();
  assert.ok(!/[A-Za-z]{4}/.test(await noticeText().innerText()));
  await errs.evaluate(() => document.getElementById('copy-invite').click());
  await errs
    .locator('#notice-text')
    .filter({ hasText: 'コピーできませんでした。URLを選択してコピーしてください' })
    .waitFor();
  await errs.evaluate(() => {
    Object.defineProperty(window.Clerk, 'session', {
      get: () => ({
        getToken: async () => {
          throw new DOMException('The operation was aborted.', 'AbortError');
        },
      }),
      configurable: true,
    });
  });
  await errs.locator('#save-cloud').click();
  await errs
    .locator('#notice-text')
    .filter({ hasText: 'エラーが発生しました。もう一度お試しください' })
    .waitFor();
  assert.ok(!(await noticeText().innerText()).includes('aborted'));
  await errs.context().close();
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
    `PASS ${checks} browser groups: account-private drafts, cloud restore, revision conflict, two-browser game, stream-mode animations, big-deck stream layout, host notice and phone landscape, short stream leaderboard and URL expiry, guest capture, paper print sheet and reader mode, responsive layout, Japanese-only error messages`,
  );
} finally {
  await browser?.close();
  await mf.dispose();
}
