import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { installClerkFixture } from './clerk-fixture.mjs';
import { setup } from './harness.mjs';
const { mf, tokens, api } = await setup();
let browser;
try {
  const origin = (await mf.ready).origin;
  browser = await chromium.launch({
    executablePath:
      process.env.CHROMIUM_PATH ||
      (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : chromium.executablePath()),
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage();

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('https://**/*', (r) => r.abort());
  await installClerkFixture(page, tokens.user_host);
  await page.addInitScript(() => {
    window.clips = [];
    window.spoken = [];
    window.recordings = [];
    window.stopped = 0;
    const stop = AudioBufferSourceNode.prototype.stop;
    AudioBufferSourceNode.prototype.stop = function (...args) {
      window.stopped++;
      return stop.apply(this, args);
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      const samples = this.buffer.getChannelData(0);
      window.clips.push({
        rate: this.buffer.sampleRate,
        duration: this.buffer.duration,
        sound: samples.some((x) => Math.abs(x) > 0.01),
      });
      return start.apply(this, args);
    };
    speechSynthesis.speak = (u) => window.spoken.push(u.text);
    HTMLAudioElement.prototype.play = async function () {
      window.recordings.push(this.src);
    };
    const text = 'あさの光がまどからさして、今日も元気に。';
    const audio = '/sample.wav';
    localStorage.setItem(
      'karuta-draft:guest',
      JSON.stringify({
        title: '読み上げ',
        cards: [
          {
            id: 'あ',
            kana: 'あ',
            text,
            image: '',
            ...(location.search === '?missing'
              ? {}
              : { audio, audioText: location.search ? '古いことば' : text }),
          },
        ],
        edits: {},
        active: null,
      }),
    );
  });
  await page.goto(origin + '/#table-play');
  await page.locator('#table-start').click();
  assert.equal(await page.evaluate(() => window.recordings.length), 1);
  assert.equal(page.workers().length, 0);
  await page.goto(origin + '/?stale=1#table-play');
  await page.locator('#table-start').click();
  await page.waitForFunction(() => window.clips.length || window.spoken.length, null, {
    timeout: 15000,
  });
  assert.deepEqual(await page.evaluate(() => window.spoken), []);
  await page.locator('.table-settings summary').click();
  await page.selectOption('#table-voice', 'chibi:yamato');
  await page.selectOption('#table-rate', '1.2');
  assert.equal(await page.inputValue('#speech-voice'), 'chibi:yamato');
  await page.click('#table-replay');
  await page.waitForFunction(() => window.clips.length === 2);
  const clips = await page.evaluate(() => window.clips);
  assert.ok(clips.every((c) => c.rate === 24000 && c.duration > 0 && c.sound));
  assert.equal(await page.evaluate(() => window.recordings.length), 0);
  await page.selectOption('#table-voice', '');
  await page.click('#table-replay');
  assert.equal(await page.evaluate(() => window.spoken.length), 1);
  // Stop while loading and restart. A failed worker on reload must use device speech.
  const workerURL = '**/chibi-worker.js';
  const gate = Promise.withResolvers();
  await page.route(workerURL, async (route) => {
    await gate.promise;
    await route.continue();
  });
  await page.goto(origin + '/?missing#table-play');
  const requested = page.waitForRequest(workerURL);
  await page.click('#table-start');
  await requested;
  await page.click('#table-stop');
  gate.resolve();
  await page.unroute(workerURL);
  await page.click('#table-start');
  await page.waitForFunction(() => window.clips.length > 0);
  assert.equal(await page.evaluate(() => window.clips.length), 1);
  await page.route(workerURL, (r) => r.abort());
  await page.reload();
  await page.click('#table-start');
  await page.waitForFunction(() => window.spoken.length === 1);
  assert.equal(await page.evaluate(() => window.clips.length), 0);
  await page.unroute(workerURL);

  // An online round uses the same synthesizer and the mute button stops playback.
  const image = (
    await (
      await api('/api/upload/image', { method: 'POST', raw: await readFile('public/icon-192.png') })
    ).json()
  ).url;
  const room = await (
    await api('/api/rooms', {
      method: 'POST',
      data: {
        cards: [
          { kana: 'あ', text: 'あさの光です', image },
          { kana: 'い', text: 'いぬが鳴きます', image },
        ],
        rules: { mode: 'all', memorizeSeconds: 0 },
      },
    })
  ).json();
  assert.ok(room.id, JSON.stringify(room));
  await page.goto(origin + '/?room=' + room.id);
  await page.click('#login');
  await page.getByText('テスト利用者', { exact: true }).waitFor();
  await page.fill('#player-name', 'テスト');
  await page.click('#join-room');
  await page.click('#enable-sound');
  await page.click('#start-game');
  await page.waitForFunction(() => window.clips.length > 0);
  await page.locator('#enable-sound').evaluate((button) => button.click());
  assert.equal(await page.evaluate(() => window.stopped), 1);
  assert.equal(await page.evaluate(() => window.spoken.length), 0);
  assert.deepEqual(errors, []);
  console.log('PASS chibi-tts', clips);
} finally {
  await browser?.close();
  await mf.dispose();
}
