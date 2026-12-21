import { playChibi, stopChibi, unlockChibi } from './chibi.js';
import { loadClerk } from './clerk-auth.js';
import { generateLocal, cancelLocal } from './local-tts.js';
const $ = (id) => document.getElementById(id),
  KANA = [
    ...'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん',
  ];
let appConfig = null,
  clerk = null,
  account = null,
  epoch = 0,
  draft = { title: 'わたしのかるた', cards: [], edits: {}, active: null },
  selected = 'あ',
  busy = false,
  recorder = null,
  recordStream = null;
let socket = null,
  playerId = null,
  roomId = null,
  game = null,
  lastRound = -1,
  sound = false,
  playback = null,
  soundVersion = 0,
  clockSkew = 0,
  libraryCursor = null,
  voices = [];
let noticeTimer = null,
  hostNoteTimer = 0,
  expiryNote = '';
// 対戦欄の文言の行に書く（主催者あての知らせを上書きしたら、その知らせの扱いをやめる）。
// brief はお手つきのような、ほかの印（順位表の印）でも分かる短い知らせ。狭い配信画面ではこれだけ1行に省く
function gameMessage(message, brief = false) {
  clearTimeout(hostNoteTimer);
  const el = $('game-message');
  el.dataset.note = '';
  el.classList.toggle('brief', brief);
  el.textContent = message;
}
function hostNote(message) {
  clearTimeout(hostNoteTimer);
  const el = $('game-message');
  el.classList.remove('brief');
  el.textContent = message;
  el.dataset.note = message ? '1' : '';
  if (message)
    hostNoteTimer = setTimeout(() => {
      if (el.dataset.note && el.textContent === message) hostNote('');
    }, 8000);
}
function notice(message, sticky = false) {
  clearTimeout(noticeTimer);
  $('notice-text').textContent = message || '';
  $('notice-close').hidden = !sticky || !message;
  if (message && !sticky) noticeTimer = setTimeout(() => notice(''), 6000);
}
$('notice-close').onclick = () => notice('');
const GENERIC_ERROR = 'エラーが発生しました。もう一度お試しください';
// アプリが投げた Error（日本語の文）だけをそのまま見せる。ブラウザ由来の英語の例外は定型文にする
function errorText(e) {
  return e instanceof Error && e.constructor === Error && e.message ? e.message : GENERIC_ERROR;
}
function error(e) {
  notice(errorText(e), true);
}
function key() {
  return `karuta-draft:${account || 'guest'}`;
}
function persist() {
  try {
    localStorage.setItem(key(), JSON.stringify(draft));
  } catch {
    notice(
      '端末の保存容量が不足しています。「この札を保存」で画像と音声を保存してから再試行してください',
    );
  }
}
function edit() {
  return (draft.edits[selected] ||= structuredClone(
    draft.cards.find((c) => c.kana === selected) || {
      id: selected,
      kana: selected,
      text: '',
      image: '',
    },
  ));
}
function updateInputs() {
  const e = edit();
  $('selected-kana').textContent = selected;
  $('card-text').value = e.text || '';
  $('preview').src = e.image || '';
  $('preview').hidden = !e.image;
  $('image-placeholder').hidden = !!e.image;
  $('audio-credit').value = e.credit || '';
  $('audio-state').textContent = e.audio ? '個別音声あり' : '個別音声なし';
  renderKana();
  syncTable();
}
function renderKana() {
  for (const b of $('kana-grid').children) {
    b.classList.toggle('selected', b.textContent === selected);
    b.classList.toggle(
      'saved',
      draft.cards.some((c) => c.kana === b.textContent),
    );
    b.setAttribute('aria-pressed', String(b.textContent === selected));
  }
  $('card-count').textContent = `${draft.cards.length} / 46 枚`;
}
function renderDraft() {
  $('deck-title').value = draft.title;
  $('active-deck').textContent = draft.active
    ? `クラウド保存済み・版 ${draft.active.revision}`
    : '未保存のかるた';
  updateInputs();
}
function restore() {
  try {
    const d = JSON.parse(localStorage.getItem(key()) || 'null');
    draft =
      d && Array.isArray(d.cards)
        ? d
        : { title: 'わたしのかるた', cards: [], edits: {}, active: null };
    draft.edits ||= {};
  } catch {
    draft = { title: 'わたしのかるた', cards: [], edits: {}, active: null };
  }
  selected = 'あ';
  renderDraft();
}
async function token() {
  return clerk?.session?.getToken() || null;
}
async function api(path, { method = 'GET', data, raw, headers = {} } = {}) {
  const gen = epoch,
    auth = await token();
  guarded(gen);
  if (auth) headers.Authorization = `Bearer ${auth}`;
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  let r;
  try {
    r = await fetch(path, {
      method,
      headers,
      body: raw ?? (data === undefined ? undefined : JSON.stringify(data)),
    });
  } catch {
    throw new Error('通信できませんでした。接続を確認してもう一度お試しください');
  }
  // HTML の 502 などは JSON ではない：エラー本文なしとして、下の「通信エラー <状態>」にまかせる
  const text = await r.text().catch(() => '');
  let b = null;
  try {
    b = text ? JSON.parse(text) : null;
  } catch {}
  if (!r.ok) throw new Error(b?.error || `通信エラー ${r.status}`);
  // 200 でも本文が JSON でなければ（HTML など）失敗として扱う。本文なし（204 など）は空として返す
  if (b === null && text) throw new Error(`通信エラー ${r.status}`);
  return b ?? {};
}
function signedIn() {
  if (!account) throw new Error('札の保存・対戦の作成にはログインしてください');
}
async function act(fn) {
  if (busy) return;
  busy = true;
  for (const b of document.querySelectorAll('button[data-lock]')) b.disabled = true;
  try {
    await fn();
  } catch (e) {
    error(e);
  } finally {
    busy = false;
    for (const b of document.querySelectorAll('button[data-lock]')) b.disabled = false;
  }
}
function guarded(gen) {
  if (gen !== epoch) throw new Error('ログイン状態が変わったため操作を中止しました');
}
async function upload(value, kind) {
  if (!value || value.startsWith('/api/media/')) return value;
  const blob = await (await fetch(value)).blob();
  return (
    await api(`/api/upload/${kind}`, {
      method: 'POST',
      raw: blob,
      headers: { 'Content-Type': blob.type },
    })
  ).url;
}
async function committedCards() {
  signedIn();
  const gen = epoch;
  const list = structuredClone(draft.cards);
  for (const c of list) {
    c.image = await upload(c.image, 'image');
    if (c.audio) c.audio = await upload(c.audio, 'audio');
    guarded(gen);
  }
  return list;
}
async function saveCard() {
  signedIn();
  const gen = epoch,
    kana = selected,
    e = structuredClone(edit());
  if (!e.text?.trim() || !e.image) throw new Error('ことばと画像を設定してください');
  e.image = await upload(e.image, 'image');
  if (e.audio) e.audio = await upload(e.audio, 'audio');
  guarded(gen);
  draft.cards = draft.cards.filter((c) => c.kana !== kana);
  draft.cards.push(e);
  draft.edits[kana] = e;
  persist();
  updateInputs();
  notice(`「${kana}」の札を保存しました`);
}
function switchTab(play) {
  if (!play && table) stopTable();
  $('editor-screen').hidden = play;
  $('play-screen').hidden = !play;
  $('editor-tab').setAttribute('aria-selected', String(!play));
  $('play-tab').setAttribute('aria-selected', String(play));
  $('editor-tab').tabIndex = play ? -1 : 0;
  $('play-tab').tabIndex = play ? 0 : -1;
}
$('editor-tab').onclick = () => switchTab(false);
$('play-tab').onclick = () => switchTab(true);
for (const tab of [$('editor-tab'), $('play-tab')])
  tab.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const play = e.key === 'Home' ? false : e.key === 'End' ? true : tab !== $('play-tab');
    switchTab(play);
    $(play ? 'play-tab' : 'editor-tab').focus();
  });
function openStudio(play) {
  switchTab(play);
  const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  document.querySelector('.tabs').scrollIntoView({ behavior, block: 'start' });
  $(play ? 'player-name' : 'card-text').focus({ preventScroll: true });
}
$('hero-create').onclick = () => openStudio(false);
$('hero-join').onclick = () => openStudio(true);

const kanaRows = [
  'あいうえお',
  'かきくけこ',
  'さしすせそ',
  'たちつてと',
  'なにぬねの',
  'はひふへほ',
  'まみむめも',
  'や ゆ よ',
  'らりるれろ',
  'わ   を',
  'ん    ',
];
for (const kana of KANA) {
  const b = document.createElement('button');
  const row = kanaRows.findIndex((line) => line.includes(kana));
  b.style.gridRow = String(row + 1);
  b.style.gridColumn = String(kanaRows[row].indexOf(kana) + 1);
  b.textContent = kana;
  b.onclick = () => {
    selected = kana;
    updateInputs();
  };
  $('kana-grid').append(b);
}
$('card-text').oninput = () => {
  edit().text = $('card-text').value;
  persist();
};
$('audio-credit').oninput = () => {
  edit().credit = $('audio-credit').value;
  persist();
};
$('deck-title').oninput = () => {
  draft.title = $('deck-title').value;
  persist();
};
$('save-card').onclick = () => act(saveCard);
$('save-card').dataset.lock = '';
$('remove-card').onclick = () => {
  if (!confirm(`「${selected}」の札を削除しますか？`)) return;
  draft.cards = draft.cards.filter((c) => c.kana !== selected);
  delete draft.edits[selected];
  persist();
  updateInputs();
};
function readData(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error('ファイルを読めません'));
    r.readAsDataURL(file);
  });
}
async function imageData(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 15_000_000)
    throw new Error('15MB以下のPNG/JPEG/WebPを選んでください');
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('画像を読み込めません。別の画像を選んでください');
  }
  const c = document.createElement('canvas'),
    ratio = Math.min(1, 900 / Math.max(bitmap.width, bitmap.height));
  c.width = Math.max(1, Math.round(bitmap.width * ratio));
  c.height = Math.max(1, Math.round(bitmap.height * ratio));
  c.getContext('2d').drawImage(bitmap, 0, 0, c.width, c.height);
  bitmap.close();
  return c.toDataURL('image/webp', 0.85);
}
$('image-file').onchange = async (e) => {
  const gen = epoch,
    kana = selected;
  try {
    const file = e.target.files[0];
    if (!file) return;
    const value = await imageData(file);
    guarded(gen);
    (draft.edits[kana] ||= { kana, id: kana, text: '' }).image = value;
    persist();
    updateInputs();
  } catch (e) {
    error(e);
  } finally {
    $('image-file').value = '';
  }
};
$('audio-file').onchange = async (e) => {
  const gen = epoch,
    kana = selected;
  try {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 5_000_000) throw new Error('音声は5MB以下にしてください');
    signedIn();
    const value = (
      await api('/api/upload/audio', {
        method: 'POST',
        raw: f,
        headers: { 'Content-Type': f.type },
      })
    ).url;
    guarded(gen);
    draft.edits[kana].audio = value;
    draft.edits[kana].audioText = draft.edits[kana].text;
    persist();
    updateInputs();
  } catch (e) {
    error(e);
  } finally {
    $('audio-file').value = '';
  }
};
$('audio-clear').onclick = () => {
  delete edit().audio;
  delete edit().credit;
  delete edit().audioText;
  persist();
  updateInputs();
};
$('audio-preview').onclick = () => {
  if (edit().audio) {
    stopSound();
    const preview = (playback = new Audio(edit().audio));
    preview.play().catch(() => {
      if (playback === preview) error(new Error('音声を再生できませんでした'));
    });
  } else notice('音声を設定してください');
};
$('record').onclick = async () => {
  try {
    if (recorder?.state === 'recording') {
      recorder.stop();
      return;
    }
    signedIn();
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error('録音にはHTTPSとマイク対応ブラウザが必要です');
    const gen = epoch,
      kana = selected;
    const micError = () =>
      new Error('マイクを使えません。ブラウザのマイクの許可と接続を確認してください');
    try {
      recordStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      throw micError();
    }
    guarded(gen);
    const chunks = [];
    const stream = recordStream;
    let recording;
    try {
      recording = new MediaRecorder(stream);
    } catch {
      throw micError();
    }
    recorder = recording;
    recording.ondataavailable = (e) => chunks.push(e.data);
    recording.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      if (recorder === recording) $('record').textContent = 'マイクで録音';
      try {
        guarded(gen);
        const blob = new Blob(chunks, { type: recording.mimeType });
        if (blob.size > 5_000_000) throw new Error('録音が長すぎます');
        signedIn();
        const value = (
          await api('/api/upload/audio', {
            method: 'POST',
            raw: blob,
            headers: { 'Content-Type': blob.type },
          })
        ).url;
        guarded(gen);
        draft.edits[kana].audio = value;
        draft.edits[kana].audioText = draft.edits[kana].text;
        persist();
        updateInputs();
      } catch (e) {
        error(e);
      }
    };
    recording.start();
    $('record').textContent = '録音を終了';
    setTimeout(() => {
      if (recording.state === 'recording') recording.stop();
    }, 45000);
  } catch (e) {
    recordStream?.getTracks().forEach((t) => t.stop());
    error(e);
  }
};
const canvas = $('drawing'),
  ctx = canvas.getContext('2d');
let drawing = false;
function clearDrawing() {
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}
clearDrawing();
$('draw-toggle').onclick = () => {
  $('draw-area').hidden = !$('draw-area').hidden;
};
$('draw-clear').onclick = clearDrawing;
function point(e) {
  const r = canvas.getBoundingClientRect();
  return [
    ((e.clientX - r.left) * canvas.width) / r.width,
    ((e.clientY - r.top) * canvas.height) / r.height,
  ];
}
canvas.onpointerdown = (e) => {
  drawing = true;
  canvas.setPointerCapture(e.pointerId);
  ctx.beginPath();
  ctx.moveTo(...point(e));
};
canvas.onpointermove = (e) => {
  if (!drawing) return;
  ctx.strokeStyle = $('pen-color').value;
  ctx.lineWidth = 7;
  ctx.lineCap = 'round';
  ctx.lineTo(...point(e));
  ctx.stroke();
};
canvas.onpointerup = canvas.onpointercancel = () => (drawing = false);
$('draw-use').onclick = () => {
  edit().image = canvas.toDataURL('image/png');
  persist();
  updateInputs();
  $('draw-area').hidden = true;
};
function makeDemo() {
  const examples = [
    ['あ', 'あさの ひかりで きょうも げんき', '☀', '#f3d883'],
    ['い', 'いちごを みんなで いただきます', '🍓', '#f2c3bc'],
    ['う', 'うみの なみが よんでいる', '🌊', '#bedce2'],
    ['え', 'えがおが あつまる たのしい ひ', '☺', '#d3debc'],
    ['お', 'おつきさまに おやすみなさい', '☾', '#cfd1e5'],
  ];
  for (const [kana, text, symbol, color] of examples) {
    const c = document.createElement('canvas');
    c.width = 400;
    c.height = 450;
    const x = c.getContext('2d');
    x.fillStyle = color;
    x.fillRect(0, 0, 400, 450);
    x.font = '160px sans-serif';
    x.textAlign = 'center';
    x.fillStyle = '#315f4d';
    x.fillText(symbol, 200, 290);
    draft.cards = draft.cards.filter((c) => c.kana !== kana);
    draft.cards.push({ id: kana, kana, text, image: c.toDataURL() });
    delete draft.edits[kana];
  }
  persist();
  updateInputs();
  notice(
    appConfig?.clerkKey
      ? account
        ? 'おためしの札を5枚つくりました。「クラウド保存」で保存し、対戦にも使えます'
        : 'おためしの札を作りました。ログインして保存・対戦できます'
      : 'おためしの札を5枚つくりました。印刷シートや読み上げ係モードで試せます。',
  );
}
$('demo').onclick = makeDemo;
async function listCloud(append = false) {
  signedIn();
  const gen = epoch;
  const b = await api(
    '/api/decks' + (append && libraryCursor ? '?cursor=' + encodeURIComponent(libraryCursor) : ''),
  );
  guarded(gen);
  if (!append) $('cloud-list').replaceChildren();
  libraryCursor = b.nextCursor;
  $('more-cloud').hidden = !libraryCursor;
  let firstNew = null;
  for (const d of b.decks) {
    const row = document.createElement('div');
    row.className = 'deck-row';
    row.dataset.deckId = d.id;
    const info = document.createElement('div');
    info.className = 'deck-info';
    const title = document.createElement('strong');
    title.textContent = d.title;
    const meta = document.createElement('small');
    meta.textContent = `${d.count}枚 ・ ${new Date(d.updated_at).toLocaleString('ja-JP')} ・ 版${d.revision}`;
    info.append(title, meta);
    const load = document.createElement('button');
    load.className = 'quiet';
    load.textContent = '開く';
    load.setAttribute('aria-label', `「${d.title}」を開く`);
    firstNew ||= load;
    load.onclick = () =>
      act(async () => {
        if (!confirm('現在の編集中の内容を置き換えますか？')) return;
        const gen = epoch,
          snapshot = JSON.stringify(draft),
          saved = await api('/api/decks/' + d.id);
        guarded(gen);
        if (snapshot !== JSON.stringify(draft))
          throw new Error('読込中に編集されたため中止しました');
        epoch++;
        cancelLocal();
        draft = {
          title: saved.title,
          cards: saved.cards,
          edits: {},
          active: { id: saved.id, revision: saved.revision },
        };
        persist();
        renderDraft();
        notice('クラウドから読み込みました');
      });
    const del = document.createElement('button');
    del.className = 'quiet danger';
    del.textContent = '削除';
    del.setAttribute('aria-label', `「${d.title}」を削除`);
    del.onclick = () =>
      act(async () => {
        if (
          !confirm(`「${d.title}」をクラウドから削除しますか？画像と音声は保存されたまま残ります。`)
        )
          return;
        const gen = epoch,
          rows = [...$('cloud-list').children],
          at = rows.indexOf(row),
          neighbour = (rows[at + 1] || rows[at - 1])?.dataset.deckId;
        await api('/api/decks/' + d.id, {
          method: 'DELETE',
          headers: { 'If-Match': String(d.revision) },
        });
        guarded(gen);
        if (draft.active?.id === d.id) {
          draft.active = null;
          persist();
          renderDraft();
        }
        await listCloud();
        notice('削除しました');
        // 消えた行のボタンからフォーカスが落ちないよう、次の行（なければ前の行、なければ更新ボタン）へ移す
        const next = neighbour
          ? [...$('cloud-list').children]
              .find((r) => r.dataset.deckId === neighbour)
              ?.querySelector('button.danger')
          : null;
        (next || $('refresh-cloud')).focus();
      });
    row.append(info, load, del);
    $('cloud-list').append(row);
  }
  // 「さらに読み込む」が最後のページで消えるときは、読み込んだ最初の行へフォーカスを移す
  if (append && !libraryCursor && firstNew) firstNew.focus();
}
async function saveCloud(copy) {
  signedIn();
  const gen = epoch,
    original = draft,
    snapshot = JSON.stringify(draft);
  const list = await committedCards();
  guarded(gen);
  const active = copy ? null : draft.active;
  const saved = await api('/api/decks' + (active ? '/' + active.id : ''), {
    method: active ? 'PUT' : 'POST',
    data: { title: draft.title, cards: list, revision: active?.revision },
  });
  guarded(gen);
  if (draft !== original) throw new Error('別のかるたに切り替わりました');
  const unchanged = snapshot === JSON.stringify(draft);
  draft.active = { id: saved.id, revision: saved.revision };
  if (unchanged) draft.cards = list;
  persist();
  renderDraft();
  notice('クラウドに保存しました');
  await listCloud();
}
$('save-cloud').onclick = () => act(() => saveCloud(false));
$('copy-cloud').onclick = () => act(() => saveCloud(true));
$('refresh-cloud').onclick = () => act(() => listCloud());
$('more-cloud').onclick = () => act(() => listCloud(true));
$('new-deck').onclick = () => {
  if (!confirm('新しいかるたを作りますか？クラウド保存していない内容は置き換わります。')) return;
  epoch++;
  cancelLocal();
  draft = { title: '新しいかるた', cards: [], edits: {}, active: null };
  persist();
  renderDraft();
};
$('export').onclick = () => {
  const blob = new Blob(
    [JSON.stringify({ version: 1, title: draft.title, cards: draft.cards }, null, 2)],
    { type: 'application/json' },
  );
  const url = URL.createObjectURL(blob),
    a = document.createElement('a');
  a.href = url;
  a.download = 'karuta.json'; // backup file
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};
$('import').onchange = async (e) => {
  const gen = epoch;
  try {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 15_000_000) throw new Error('ファイルが大きすぎます');
    let b;
    try {
      b = JSON.parse(await f.text());
    } catch {
      throw new Error('かるたのファイルの形式が正しくありません');
    }
    guarded(gen);
    if (
      !b ||
      typeof b !== 'object' ||
      !Array.isArray(b.cards) ||
      b.cards.length > 46 ||
      typeof b.title !== 'string' ||
      b.title.length > 80
    )
      throw new Error('かるたのファイルの形式が正しくありません');
    const seen = new Set();
    for (const c of b.cards) {
      if (
        !c ||
        typeof c !== 'object' ||
        !KANA.includes(c.kana) ||
        seen.has(c.kana) ||
        typeof c.text !== 'string' ||
        !c.text.trim() ||
        c.text.length > 200 ||
        !(
          /^\/api\/media\/image\/[a-f0-9]{64}$/.test(c.image) ||
          /^data:image\/(png|jpeg|webp);base64,/.test(c.image)
        ) ||
        (c.audio &&
          !(
            /^\/api\/media\/audio\/[a-f0-9]{64}$/.test(c.audio) ||
            /^data:audio\/[a-z0-9.;=+-]+;base64,/i.test(c.audio)
          ))
      )
        throw new Error('札の形式が不正です');
      seen.add(c.kana);
      c.id = c.kana;
    }
    epoch++;
    cancelLocal();
    draft = { title: b.title, cards: b.cards, edits: {}, active: null };
    persist();
    renderDraft();
    notice('ファイルから読み込みました');
  } catch (e) {
    error(e);
  } finally {
    e.target.value = '';
  }
};
// 入力の誤りは、その欄にフォーカスを移して知らせる
function fieldError(id, message) {
  const el = $(id);
  el.setAttribute('aria-invalid', 'true');
  el.focus();
  el.addEventListener('input', () => el.removeAttribute('aria-invalid'), { once: true });
  throw new Error(message);
}
function checkName() {
  if (!$('player-name').value.trim()) fieldError('player-name', '名前を入力してください');
}
// 範囲は src/types.ts の rules() と同じ（送信時は秒に丸める）
function checkRules() {
  const mode = $('mode').value,
    fields = [
      ['memorize', '覚える時間', (v) => v * 60 >= 0 && v * 60 <= 1800, '0〜30分'],
      mode === 'time' && [
        'duration',
        '対戦時間',
        (v) => Math.round(v * 60) >= 10 && v * 60 <= 3600,
        '0.17（10秒）〜60分',
      ],
      mode === 'target' && [
        'target',
        '目標の枚数',
        (v) => Number.isInteger(v) && v >= 1 && v <= Math.min(46, draft.cards.length || 46),
        `1〜${Math.min(46, draft.cards.length || 46)}枚の整数`,
      ],
    ];
  for (const [id, label, ok, range] of fields.filter(Boolean)) {
    const el = $(id),
      text = el.value.trim();
    if (text === '' || el.validity.badInput) fieldError(id, `${label}を入力してください`);
    if (!Number.isFinite(Number(text)) || !ok(Number(text)))
      fieldError(id, `${label}は${range}で入力してください`);
  }
}
async function createRoom() {
  signedIn();
  checkName();
  checkRules();
  const gen = epoch;
  const list = await committedCards();
  guarded(gen);
  const b = await api('/api/rooms', {
    method: 'POST',
    data: {
      cards: list,
      rules: {
        mode: $('mode').value,
        memorizeSeconds: Math.round(Number($('memorize').value) * 60),
        // 使わない設定は、欄に残った値ではなく既定値を送る
        durationSeconds:
          $('mode').value === 'time' ? Math.round(Number($('duration').value) * 60) : 300,
        target:
          $('mode').value === 'target'
            ? Number($('target').value)
            : Math.min(3, Math.max(1, list.length)),
      },
      ttl: Number($('ttl').value),
    },
  });
  guarded(gen);
  $('room-url').value = b.url;
  await joinRoom(b.id);
}
function parseRoom(s) {
  try {
    const u = new URL(s);
    return u.searchParams.get('room');
  } catch {
    return s;
  }
}
// 再接続用の合言葉はタブごと（sessionStorage）に部屋IDで保存する。サーバーにはハッシュだけが残る
const resumeKey = (id) => 'karuta-resume:' + id;
function savedResume(id) {
  try {
    const v = JSON.parse(sessionStorage.getItem(resumeKey(id)) || 'null');
    return typeof v?.playerId === 'string' && typeof v?.resume === 'string' ? v : null;
  } catch {
    return null;
  }
}
function forgetResume(id) {
  try {
    sessionStorage.removeItem(resumeKey(id));
  } catch {}
}
// 通信が切れたら、ページを開いている間は間隔を広げながら（最長30秒）つなぎ直す
const RETRY_MAX_MS = 30000;
let reconnectDelay = 1000,
  reconnectTimer = 0,
  reconnectRoom = null,
  resuming = false;
function dropRoomParam() {
  const u = new URL(location.href);
  if (!u.searchParams.has('room')) return;
  u.searchParams.delete('room');
  history.replaceState(null, '', u.pathname + u.search + u.hash);
}
// 終わった対戦・参加できない対戦の招待URLで来たとき：参加フォームの代わりに案内を出す
function roomClosed(id, message) {
  setConnectionState('closed');
  forgetResume(id);
  clearTimeout(reconnectTimer);
  reconnectRoom = null;
  dropRoomParam();
  // 招待で来た人の画面のまま（対戦をつくるフォームは出さない）。名前欄と参加ボタンも隠す
  document.body.classList.remove('in-game');
  document.body.classList.add('invite-landing');
  $('game').hidden = true;
  $('setup-title').textContent = message;
  $('join-room').hidden = true;
  $('player-name').closest('label').hidden = true;
  if (!$('room-closed-link')) {
    const a = document.createElement('a');
    a.id = 'room-closed-link';
    a.href = '/';
    a.textContent = 'トップへ戻る';
    $('setup-title').after(a);
  }
  notice(`${message}。新しい対戦は主催者の招待URLから参加してください`, true);
}
const RECONNECTING = '接続が切れました。つなぎ直しています…';
const KICKED = '主催者によって退出になりました';
function showReconnecting() {
  const message = RECONNECTING;
  gameMessage(message);
  if ($('game').hidden) notice(message, true);
}
function scheduleReconnect(id) {
  setConnectionState('reconnecting');
  clearTimeout(reconnectTimer);
  reconnectRoom = id;
  showReconnecting();
  reconnectTimer = setTimeout(() => reconnectNow(), reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, RETRY_MAX_MS);
}
async function reconnectNow() {
  const id = reconnectRoom;
  if (!id || resuming || (socket && socket.readyState < 2)) return;
  clearTimeout(reconnectTimer);
  resuming = true;
  try {
    await resumeRoom(id);
  } catch (e) {
    gameMessage(errorText(e));
    error(e);
  } finally {
    resuming = false;
  }
}
window.addEventListener('online', reconnectNow);
// 通信が途絶えたまま閉じない接続（電波切れなど）を見つける：15秒ごとに ping を送り、
// 8秒以内に何も届かなければ切れたものとしてつなぎ直す
const PING_MS = 15000,
  PONG_TIMEOUT_MS = 8000;
let heartbeat = 0,
  pongTimer = 0,
  lastSeen = 0;
function stopHeartbeat() {
  clearInterval(heartbeat);
  clearTimeout(pongTimer);
}
function startHeartbeat(ws) {
  stopHeartbeat();
  lastSeen = Date.now();
  heartbeat = setInterval(() => {
    if (socket !== ws) return stopHeartbeat();
    const sent = Date.now();
    try {
      ws.send('{"type":"ping"}');
    } catch {}
    clearTimeout(pongTimer);
    pongTimer = setTimeout(() => lastSeen < sent && dropSocket(ws), PONG_TIMEOUT_MS);
  }, PING_MS);
}
// 応答のない接続を捨てる。socket を先に外すので、reconnectNow は待たずにつなぎ直せる
function dropSocket(ws) {
  if (!ws || socket !== ws) return;
  stopHeartbeat();
  socket = null;
  try {
    ws.close();
  } catch {}
  stopSound();
  if (game?.phase === 'ended' || !roomId) return;
  if (savedResume(roomId)) scheduleReconnect(roomId);
  else {
    setConnectionState('closed');
    gameMessage('接続が切れました。ページを再読み込みすると、同じ参加者として戻れます。');
  }
}
// Ping now and drop the socket if nothing comes back within TAP_REPLY_MS.
const TAP_REPLY_MS = 3000;
let tapTimer = 0;
function probe(ws) {
  if (socket !== ws || ws.readyState !== 1) return;
  const sent = Date.now();
  try {
    ws.send('{"type":"ping"}');
  } catch {}
  setTimeout(() => socket === ws && lastSeen < sent && dropSocket(ws), TAP_REPLY_MS);
}
window.addEventListener('offline', () => {
  if (!socket) return;
  setConnectionState('reconnecting');
  dropSocket(socket);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // Back to the tab: the socket may have died while hidden (timers are throttled there).
  if (socket) probe(socket);
  reconnectNow();
});
async function joinRoom(id) {
  if (!/^[a-f0-9]{64}$/.test(id || '')) throw new Error('招待URLを確認してください');
  if (socket && socket.readyState < 2) throw new Error('既に対戦に参加しています');
  const name = $('player-name').value.trim();
  if (!name) throw new Error('名前を入力してください');
  const b = await api(`/api/rooms/${id}/join`, { method: 'POST', data: { name } });
  try {
    sessionStorage.setItem(
      resumeKey(id),
      JSON.stringify({ playerId: b.playerId, resume: b.resume }),
    );
  } catch {}
  connectRoom(id, b);
}
// 再読み込みや通信の切断のあと、同じ参加者として戻る（得点と主催者の役割はそのまま）
async function resumeRoom(id) {
  const saved = savedResume(id);
  if (!saved) return false;
  let r, b;
  try {
    r = await fetch(`/api/rooms/${id}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(saved),
    });
    b = await r.json();
  } catch {
    // オフラインなど通信の失敗：合言葉は残して、あとでもう一度
    scheduleReconnect(id);
    return true;
  }
  if (r.ok) {
    connectRoom(id, b);
    return true;
  }
  if (r.status === 410 && b.final) renderFinal(id, saved, b.final);
  else if (r.status === 404 || r.status === 410) roomClosed(id, 'この対戦は終了しました');
  else if (r.status === 409) roomClosed(id, 'この対戦はすでに始まっています');
  else if (r.status === 403 && b.error === KICKED) roomClosed(id, KICKED);
  else if (r.status === 403) {
    // 合言葉が合わない（開始前に席が空いた）：参加フォームから入り直してもらう
    forgetResume(id);
    reconnectRoom = null;
    setConnectionState('closed');
    gameMessage('');
    throw new Error(b.error || '再接続できません。もう一度参加してください');
  } else scheduleReconnect(id);
  return false;
}
// 通信が切れている間に対戦が終わった：サーバーに少しの間だけ残る結果（名前と得点）から結果画面を出す
function renderFinal(id, saved, final) {
  forgetResume(id);
  clearTimeout(reconnectTimer);
  reconnectRoom = null;
  const same = game && roomId === id;
  if (!same) {
    lastRound = -1;
    seenTake = undefined;
    playersSig = '';
  }
  roomId = id;
  playerId = saved.playerId;
  showGameView(id);
  dropRoomParam();
  const players = final.players.map((p) => ({ ...p, connected: true, lockedOut: false }));
  renderGame({
    ...(same ? game : { board: [] }),
    type: 'state',
    phase: 'ended',
    reason: final.reason,
    cancelled: !!final.cancelled,
    notStarted: final.notStarted ?? !final.round,
    rules: final.rules,
    players,
    taken: final.taken,
    round: final.round,
    prompt: null,
    lastTake: same ? game.lastTake : null,
    lastSkip: same ? game.lastSkip : null,
    lockedOut: false,
    cardTimeoutAt: 0,
    serverNow: Date.now(),
  });
}
// 招待URLを開いたとき（合言葉なし）：終わった・始まった対戦なら参加フォームを出さない
async function probeRoom(id) {
  let r;
  try {
    r = await fetch(`/api/rooms/${id}/status`);
  } catch {
    return;
  }
  if (r.status === 404 || r.status === 410) roomClosed(id, 'この対戦は終了しました');
  else if (r.ok && (await r.json().catch(() => ({ phase: 'lobby' }))).phase !== 'lobby')
    roomClosed(id, 'この対戦はすでに始まっています');
}
function connectRoom(id, b) {
  clearTimeout(reconnectTimer);
  const same = roomId === id && playerId === b.playerId;
  playerId = b.playerId;
  roomId = id;
  if (!same) {
    lastRound = -1;
    seenTake = undefined;
    playersSig = '';
  }
  const url = new URL(`/api/rooms/${id}/ws`, location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('ticket', b.ticket);
  const ws = (socket = new WebSocket(url));
  ws.onopen = () => {
    if (socket !== ws) return;
    startHeartbeat(ws);
    setConnectionState('open');
    reconnectDelay = 1000;
    reconnectRoom = null;
    if ($('game-message').textContent === RECONNECTING) gameMessage('');
    if ($('notice-text').textContent === RECONNECTING) notice('');
  };
  ws.onmessage = (e) => {
    if (socket !== ws) return;
    lastSeen = Date.now();
    const b = JSON.parse(e.data);
    if (b.type === 'state') {
      if (b.phase === 'ended') {
        // 結果は画面に残し、URLからは終わった対戦のIDを外す（再読み込みで参加画面に戻らない）
        forgetResume(id);
        dropRoomParam();
      }
      renderGame(b);
    } else if (b.type === 'notice') {
      // 主催者あて：退出させた人を通信環境では止められなかったときの知らせ。
      // 札や配信画面に重ならないよう対戦欄の文言の行に出し、8秒か場面が変わったら消す
      hostNote(b.message);
    } else if (b.type === 'miss' || b.type === 'error') {
      // 同じ文言でも読み上げ直されるよう、いったん空にしてから次のフレームで書く
      gameMessage('');
      requestAnimationFrame(() => gameMessage(b.message, b.type === 'miss'));
      if (b.type === 'miss' && tapped && !still())
        tapped.animate(
          [0, -8, 8, -6, 6, -3, 0].map((x) => ({ transform: `translateX(${x}px)` })),
          { duration: 360, easing: 'ease-out' },
        );
    }
  };
  ws.onclose = (e) => {
    if (socket !== ws) return;
    stopHeartbeat();
    stopSound();
    if (game?.phase === 'ended') return;
    // 主催者に退出させられた：つなぎ直さず、参加フォームも出さない
    if (e.code === 4003) {
      roomClosed(id, KICKED);
      return;
    }
    if (e.code === 4000) {
      setConnectionState('closed');
      gameMessage('別の画面でこの対戦に入り直したため、この画面の接続を切りました。');
      return;
    }
    if (savedResume(id)) {
      scheduleReconnect(id);
      return;
    }
    setConnectionState('closed');
    gameMessage('接続が切れました。ページを再読み込みすると、同じ参加者として戻れます。');
  };
  ws.onerror = () => socket === ws && notice('対戦に接続できません。期限や接続を確認してください');
  showGameView(id);
  history.replaceState(null, '', `?room=${id}`);
}
function showGameView(id) {
  $('game').hidden = false;
  notice('');
  document.body.classList.remove('invite-landing');
  document.body.classList.add('in-game');
  applyStream();
  $('invite').value = `${location.origin}/?room=${id}`;
  document.body.classList.add('room-view');
  switchTab(true);
  $('game').scrollIntoView({ behavior: 'auto', block: 'start' });
}
$('create-room').onclick = () => act(createRoom);
$('create-room').dataset.lock = '';
$('join-room').onclick = () =>
  act(() => {
    checkName();
    return joinRoom(parseRoom($('room-url').value.trim()));
  });
$('join-room').dataset.lock = '';
function send(value) {
  const ws = socket;
  if (ws?.readyState !== 1) return;
  ws.send(JSON.stringify(value));
  // Every tap gets an answer (state, miss or error). None within 3 s: check the line right away
  // instead of waiting for the next heartbeat, so a dead board does not look alive for long.
  if (value.type !== 'tap') return;
  const sent = Date.now();
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => socket === ws && lastSeen < sent && probe(ws), TAP_REPLY_MS);
}
$('start-game').onclick = () => send({ type: 'start' });
$('end-game').onclick = () => {
  if (confirm('対戦を終了しますか？招待URLは使えなくなり、結果は10分後に削除されます'))
    send({ type: 'end' });
};
// 配信中は招待URLを伏せておき、必要なときだけ表示する（コピーは常に本物のURL）
$('reveal-invite').onclick = () => {
  const on = $('invite-row').classList.toggle('revealed');
  $('reveal-invite').setAttribute('aria-pressed', String(on));
  $('reveal-invite').textContent = on ? 'URLを隠す' : 'URLを表示';
};
// 名前欄で Enter を押したら、招待で来た人は参加、それ以外は対戦をつくる
$('player-name').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  $(document.body.classList.contains('invite-landing') ? 'join-room' : 'create-room').click();
});
$('room-url').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  $('join-room').click();
});
// 勝利条件に関係する設定だけを見せる
function syncMode() {
  const mode = $('mode').value;
  $('duration').closest('label').hidden = mode !== 'time';
  $('target').closest('label').hidden = mode !== 'target';
}
$('mode').addEventListener('change', syncMode);
syncMode();
$('copy-invite').onclick = () =>
  Promise.resolve()
    .then(() => navigator.clipboard.writeText($('invite').value))
    .then(() => notice('招待URLをコピーしました'))
    .catch(() => error(new Error('コピーできませんでした。URLを選択してコピーしてください')));
function stopSound() {
  soundVersion++;
  stopChibi();
  window.speechSynthesis?.cancel();
  if (playback) {
    playback.pause();
    playback.src = '';
    playback = null;
  }
}
// Invalidate even when replaying the same card or toggling mute during synthesis.
async function speak({ text, audio, audioText }, stillCurrent = () => true) {
  stopSound();
  const version = soundVersion;
  const current = () => version === soundVersion && stillCurrent();
  if (audio && (!audioText || audioText === text)) {
    playback = new Audio(audio);
    try {
      await playback.play();
      return;
    } catch {
      if (!current()) return;
      notice('音声を再生できなかったので、自動で読み上げます');
    }
  }
  if (!current()) return;
  const selected = $('speech-voice').value;
  const rate = Number($('speech-rate').value);
  if (selected.startsWith('chibi:')) {
    try {
      await playChibi(text, selected.slice(6), rate, current);
      return;
    } catch {
      if (!current()) return;
      stopChibi();
      notice('chibi-tts を使えなかったので、端末の音声で読み上げます');
    }
  }
  if (!window.speechSynthesis || !window.SpeechSynthesisUtterance)
    return notice('読み上げを利用できません。札のことばを画面で確認してください');
  const speech = new SpeechSynthesisUtterance(text);
  speech.lang = 'ja-JP';
  speech.rate = rate;
  speech.voice = speechSynthesis.getVoices().find((v) => v.voiceURI === selected) || null;
  speechSynthesis.speak(speech);
}
async function readPrompt() {
  stopSound();
  if (!sound || !game?.prompt || game.phase !== 'play') return;
  const round = game.round;
  await speak(game.prompt, () => game.round === round && game.phase === 'play');
}
$('enable-sound').onclick = () => {
  sound = !sound;
  $('enable-sound').textContent = sound ? '音声をミュート' : '音声を有効にする';
  if (!sound) return stopSound();
  // A round can start well after the enabling tap on mobile.
  if ($('speech-voice').value.startsWith('chibi:')) unlockChibi().catch(() => {});
  readPrompt();
};
$('replay').onclick = readPrompt;
function speechVoices() {
  for (const id of ['speech-voice', 'table-voice']) {
    const select = $(id),
      selected = select.value;
    select.replaceChildren(
      new Option('chibi-tts（mio）', 'chibi:mio'),
      new Option('chibi-tts（yamato）', 'chibi:yamato'),
      new Option('端末の標準音声', ''),
    );
    for (const v of (window.speechSynthesis?.getVoices() ?? []).filter((v) => /^ja/i.test(v.lang)))
      select.add(new Option(v.name, v.voiceURI));
    select.value = selected;
    if (select.selectedIndex < 0) select.selectedIndex = 0;
  }
}
for (const [a, b] of [
  ['speech-voice', 'table-voice'],
  ['speech-rate', 'table-rate'],
]) {
  $(a).onchange = () => ($(b).value = $(a).value);
  $(b).onchange = () => ($(a).value = $(b).value);
}
if (window.speechSynthesis) speechSynthesis.onvoiceschanged = speechVoices;
speechVoices();
const printable = () =>
  draft.cards
    .filter((c) => c.text?.trim())
    .sort((a, b) => KANA.indexOf(a.kana) - KANA.indexOf(b.kana));
function unsavedNote() {
  const dirty = Object.entries(draft.edits).some(([k, e]) => {
    const c = draft.cards.find((c) => c.kana === k);
    return c ? JSON.stringify(c) !== JSON.stringify(e) : !!(e.text?.trim() || e.image);
  });
  return dirty ? '保存していない編集があります。「この札を保存」した札だけが対象です。' : '';
}
const NO_CARDS =
  'まだ札がありません。おためしの札を5枚つくるか、札づくり画面で札を保存してください（保存には無料のログインが必要です）。';
let printOpener = null;
const behindPrint = () =>
  document.querySelectorAll('body > .skip-link, body > header, body > main, body > footer');
function sheetCard(c, kind) {
  const el = document.createElement('div'),
    kana = document.createElement('b');
  el.className = `pcard ${kind}`;
  kana.className = 'pkana';
  kana.textContent = c.kana;
  if (kind === 'torifuda') {
    if (c.image) {
      const img = document.createElement('img');
      img.src = c.image;
      img.alt = '';
      el.append(img);
    }
    el.append(kana);
  } else {
    const text = document.createElement('p');
    text.className = 'ptext';
    if ([...c.text].length > 40) el.classList.add('long');
    if ([...c.text].length > 110) el.classList.add('xlong');
    text.classList.toggle('spaced', /\s/.test(c.text));
    text.textContent = c.text;
    el.append(kana, text);
  }
  return el;
}
function openPrint(opener) {
  const cards = printable(),
    body = $('print-body');
  body.replaceChildren();
  $('print-notice').textContent = cards.length
    ? unsavedNote()
    : [NO_CARDS, unsavedNote()].filter(Boolean).join(' ');
  $('print-go').hidden = !cards.length;
  const credits = [...new Set(cards.map((c) => c.credit?.trim()).filter(Boolean))];
  for (const [kind, name] of [
    ['torifuda', '取り札'],
    ['yomifuda', '読み札'],
  ])
    for (let i = 0; cards.length && i < cards.length; i += 9) {
      const page = document.createElement('section'),
        h = document.createElement('h2'),
        grid = document.createElement('div');
      page.className = 'print-page';
      h.textContent = `${draft.title}｜${name}（${i / 9 + 1}/${Math.ceil(cards.length / 9)}）`;
      grid.className = 'print-grid';
      grid.append(...cards.slice(i, i + 9).map((c) => sheetCard(c, kind)));
      page.append(h, grid);
      if (credits.length) {
        const f = document.createElement('small');
        f.textContent = `音声クレジット：${credits.join(' / ')}`;
        page.append(f);
      }
      body.append(page);
    }
  printOpener = opener;
  for (const el of behindPrint()) el.inert = true;
  $('print-sheet').hidden = false;
  document.body.classList.add('print-open');
  $('print-sheet').scrollTop = 0;
  $($('print-go').hidden ? 'print-close' : 'print-go').focus({ preventScroll: true });
}
function closePrint() {
  $('print-sheet').hidden = true;
  document.body.classList.remove('print-open');
  for (const el of behindPrint()) el.inert = false;
  printOpener?.focus({ preventScroll: true });
}
async function printSheet() {
  const imgs = [...$('print-body').querySelectorAll('img')];
  await Promise.race([
    Promise.all(imgs.map((i) => i.decode().catch(() => {}))),
    new Promise((r) => setTimeout(r, 4000)),
  ]);
  window.print();
}
$('print-open').onclick = () => openPrint($('print-open'));
$('table-print').onclick = () => openPrint($('table-print'));
$('print-close').onclick = closePrint;
$('print-go').onclick = () => printSheet().catch(error);
document.addEventListener('keydown', (e) => {
  const sheet = $('print-sheet');
  if (sheet.hidden) return;
  if (e.key === 'Escape') return closePrint();
  if (e.key !== 'Tab') return;
  const items = [
    ...sheet.querySelectorAll('button, a[href], input, select, textarea, [tabindex]'),
  ].filter((el) => !el.disabled && !el.hidden && el.tabIndex >= 0 && el.getClientRects().length);
  if (!items.length) return e.preventDefault();
  const first = items[0],
    last = items[items.length - 1],
    active = document.activeElement;
  if (!sheet.contains(active) || (e.shiftKey && active === first)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
});
let table = null;
function shuffle(list) {
  const a = [...list],
    r = new Uint32Array(a.length);
  crypto.getRandomValues(r);
  for (let i = a.length - 1; i > 0; i--) {
    const j = r[i] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
// 読み上げ係の進み具合を端末に保存し、同じ札の組み合わせなら続きから読めるようにする
const tableKey = () => `karuta-table:${account || 'guest'}`,
  tableSig = (cards) => JSON.stringify(cards.map((c) => [c.kana, c.text]));
function saveTable() {
  try {
    if (table && table.i < table.order.length)
      localStorage.setItem(
        tableKey(),
        JSON.stringify({
          sig: tableSig(printable()),
          order: table.order.map((c) => c.kana),
          i: table.i,
        }),
      );
    else localStorage.removeItem(tableKey());
  } catch {}
}
function savedTable() {
  try {
    const t = JSON.parse(localStorage.getItem(tableKey()) || 'null'),
      cards = printable();
    if (!t || t.sig !== tableSig(cards) || !(t.i > 0 && t.i < t.order.length)) return null;
    const order = t.order.map((k) => cards.find((c) => c.kana === k));
    return order.every(Boolean) && order.length === cards.length ? { order, i: t.i } : null;
  } catch {
    return null;
  }
}
function syncTable() {
  if (!$('table-empty')) return;
  const none = !printable().length,
    saved = !table && !none && savedTable();
  $('table-empty').hidden = !none;
  $('table-start').disabled = none;
  $('table-resume').hidden = !saved;
  if (saved)
    $('table-resume').textContent = `続きから読む（${saved.i + 1} / ${saved.order.length} 枚目）`;
  $('table-start').textContent = saved ? '最初から' : '読み上げをはじめる';
  $('table-start').classList.toggle('primary', !saved);
  $('table-start').classList.toggle('quiet', !!saved);
  if (none) $('table-status').textContent = NO_CARDS;
  else if (!table) $('table-status').textContent = '';
}
const motion = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
function renderTable() {
  const done = table.i >= table.order.length,
    c = table.order[table.i];
  $('table-reader').hidden = false;
  $('table-start').hidden = true;
  $('table-next').hidden = $('table-replay').hidden = done;
  $('table-restart').hidden = !done;
  $('table-prev').disabled = table.i === 0;
  $('table-progress').textContent = done ? '' : `${table.i + 1} / ${table.order.length} 枚目`;
  $('table-announce').textContent = done
    ? 'すべての札を読みました'
    : $('table-progress').textContent;
  $('table-kana').textContent = !done && $('table-show').checked ? c.kana : '';
  $('table-text').textContent = done
    ? 'すべての札を読みました'
    : $('table-show').checked
      ? c.text
      : 'ことばを隠しています。声を聞いて札を探してください。';
  $('table-credit').textContent = !done && c.credit ? c.credit : '';
}
function readTable() {
  const c = table?.order[table.i];
  if (!c) return stopSound();
  const t = table;
  speak(c, () => table === t && table.order[table.i] === c).catch(error);
}
let wakeLock = null;
async function holdScreen() {
  try {
    if (wakeLock || document.visibilityState !== 'visible') return;
    const lock = await navigator.wakeLock?.request('screen');
    if (!lock) return;
    if (!table || table.i >= table.order.length) return lock.release().catch(() => {});
    wakeLock = lock;
    lock.addEventListener('release', () => {
      if (wakeLock === lock) wakeLock = null;
    });
  } catch {}
}
function releaseScreen() {
  const lock = wakeLock;
  wakeLock = null;
  lock?.release().catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') releaseScreen();
  else if (table && table.i < table.order.length) holdScreen();
});
function startTable() {
  const cards = printable();
  if (!cards.length) {
    syncTable();
    return;
  }
  const refocus = [$('table-start'), $('table-restart'), $('table-resume')].includes(
    document.activeElement,
  );
  stopSound();
  $('table-status').textContent = unsavedNote();
  table = { order: shuffle(cards), i: 0 };
  beginTable(refocus);
}
function beginTable(refocus) {
  $('table-empty').hidden = true;
  $('table-resume').hidden = true;
  saveTable();
  renderTable();
  if (refocus) $('table-next').focus({ preventScroll: true });
  $('table-reader').scrollIntoView({ behavior: motion(), block: 'start' });
  readTable();
  holdScreen();
}
function stopTable() {
  stopSound();
  releaseScreen();
  // 「やめる」では位置を残し、あとで「続きから読む」で戻れるようにする
  table = null;
  $('table-reader').hidden = true;
  $('table-start').hidden = false;
  syncTable();
  $($('table-resume').hidden ? 'table-start' : 'table-resume').focus({ preventScroll: true });
}
$('table-start').onclick = $('table-restart').onclick = startTable;
$('table-resume').onclick = () => {
  const saved = savedTable();
  if (!saved) return syncTable();
  stopSound();
  $('table-status').textContent = unsavedNote();
  table = saved;
  beginTable(true);
};
$('table-next').onclick = () => {
  if (!table) return;
  table.i++;
  saveTable();
  renderTable();
  readTable();
  if (table.i >= table.order.length) {
    releaseScreen();
    $('table-restart').focus({ preventScroll: true });
  }
};
$('table-prev').onclick = () => {
  if (!table || table.i === 0) return;
  const wasDone = table.i >= table.order.length;
  table.i--;
  saveTable();
  renderTable();
  if (wasDone) {
    $('table-next').focus({ preventScroll: true });
    holdScreen();
  }
  readTable();
};
$('table-replay').onclick = readTable;
$('table-demo').onclick = () => {
  makeDemo();
  syncTable();
  $('table-start').focus({ preventScroll: true });
};
$('table-to-editor').onclick = () => openStudio(false);
$('table-stop').onclick = stopTable;
$('table-show').onchange = () => table && renderTable();
function openTable() {
  switchTab(true);
  $('table-play').scrollIntoView({ behavior: motion(), block: 'start' });
  const target = table
    ? $('table-next')
    : !$('table-resume').hidden
      ? $('table-resume')
      : $('table-start').hidden
        ? null
        : $('table-start');
  ($('table-start').disabled || !target ? $('table-play-title') : target).focus({
    preventScroll: true,
  });
}
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href$="#table-play"]');
  if (!a || a.pathname !== location.pathname) return;
  e.preventDefault();
  if (location.hash !== '#table-play') history.replaceState(null, '', '#table-play');
  openTable();
});
window.addEventListener('hashchange', () => location.hash === '#table-play' && openTable());

const PALETTE = [
  '#b3261e',
  '#1a5fa8',
  '#24753f',
  '#6d42a8',
  '#a94f00',
  '#0f716e',
  '#a02a6e',
  '#4f5c16',
  '#7a4a1e',
  '#3d3fa0',
  '#55606b',
  '#00607a',
];
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const wide = matchMedia('(min-width: 900px)');
let seenTake, seenSkip, takeTimer, playersSig, tapped, streamPref, holdPlayers, liveNow;
try {
  streamPref = localStorage.getItem('karuta-stream') === '1';
} catch {}
const seat = (id) => Math.max(0, game?.players.findIndex((p) => p.id === id) ?? 0);
const colorOf = (id) => PALETTE[seat(id) % PALETTE.length];
const who = (p) => (p.id === playerId ? 'あなた' : `${p.name}さん`);
function setText(id, value) {
  const el = typeof id === 'string' ? $(id) : id;
  if (el.textContent !== value) el.textContent = value;
}
function chipFor(id) {
  const chip = document.createElement('i');
  chip.className = 'chip';
  chip.textContent = String(seat(id) + 1);
  chip.setAttribute('aria-hidden', 'true');
  return chip;
}
function icons() {
  if ($('icon-font')) return;
  const link = document.createElement('link');
  link.id = 'icon-font';
  link.rel = 'stylesheet';
  link.href =
    'https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@48,500,1,0&icon_names=block,emoji_events,expand_more,person_remove,wifi_off&display=block';
  link.onload = () =>
    document.fonts
      .load('48px "Material Symbols Outlined"', 'emoji_events')
      .then((f) => f.length && document.body.classList.add('icons-ready'))
      .catch(() => {});
  document.head.append(link);
}
// 配信画面はパソコン幅のときだけ。狭い画面では設定を覚えたまま通常表示にする
function applyStream() {
  const on = !!streamPref && wide.matches && !$('game').hidden,
    was = document.body.classList.contains('stream-mode');
  document.body.classList.toggle('stream-mode', on);
  $('stream-toggle').setAttribute('aria-pressed', String(on));
  setText('stream-toggle', on ? '通常画面に戻る' : '配信画面にする');
  if (on) icons();
  if (was !== on) requestAnimationFrame(() => (fitBoard(), fitPlayers()));
  return on;
}
function setStream(on, fullscreen = true) {
  streamPref = on;
  try {
    localStorage.setItem('karuta-stream', on ? '1' : '0');
  } catch {}
  on = applyStream();
  if (on && fullscreen && !document.fullscreenElement)
    document.documentElement.requestFullscreen?.().catch(() => {});
  if (!on && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}
wide.addEventListener('change', applyStream);
const roomy = matchMedia('(min-width: 751px)');
const openSettings = () => ($('game-settings').open = roomy.matches);
roomy.addEventListener('change', openSettings);
openSettings();
$('stream-toggle').onclick = () => setStream(!document.body.classList.contains('stream-mode'));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('stream-mode')) setStream(false);
});
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && document.body.classList.contains('stream-mode'))
    setStream(false);
});
function fitBoard() {
  const board = $('board'),
    n = board.children.length;
  if (!document.body.classList.contains('stream-mode') || !n) {
    board.style.removeProperty('--cols');
    board.style.removeProperty('--card-w');
    return;
  }
  const { width: W, height: H } = board.getBoundingClientRect(),
    gap = parseFloat(getComputedStyle(board).gap) || 0;
  let best = [1, 0];
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols),
      w = Math.min((W - gap * (cols - 1)) / cols, ((H - gap * (rows - 1)) / rows) * 0.8);
    if (w > best[1]) best = [cols, w];
  }
  const w = Math.floor(best[1]) + 'px';
  if (
    board.style.getPropertyValue('--card-w') === w &&
    board.style.getPropertyValue('--cols') === String(best[0])
  )
    return;
  board.style.setProperty('--cols', best[0]);
  board.style.setProperty('--card-w', w);
}
// 札の欄の大きさは左の列（読み札・順位表）の中身でも変わるので、札の欄そのものも見る
const boardObserver = new ResizeObserver(() => fitBoard());
boardObserver.observe($('board').parentElement);
boardObserver.observe($('board'));
// 長い読み札は、札の中に収まるまで文字を少しずつ小さくする
function fitPrompt() {
  const text = $('prompt-text'),
    box = text.closest('.yomi-front');
  text.style.fontSize = '';
  box.classList.remove('squeezed');
  // 前に合わせたときの送れる枠の状態（ぼかし・下向きの印）を外してから測る。外さないと、前の印の位置で札が
  // はみ出して見えたり、知らせが消えて高さが戻っても小さいまま送れる枠に残ったりする。
  // キーボードで文の欄にいるときは、フォーカスを失わないよう tabindex だけは残す（見た目には効かない）
  if (document.activeElement !== text) text.removeAttribute('tabindex');
  text.classList.remove('more');
  if ($('prompt-more')) $('prompt-more').hidden = true;
  // スマホを横にしたときは文の部分だけが送れる枠になる。12pxでも入らなければ送れるようにし、キーボードでも届くようにする
  const scrollable = () => {
    if (text.scrollHeight > text.clientHeight + 1) text.tabIndex = 0;
    else text.removeAttribute('tabindex');
    promptCue();
  };
  if (!box.clientHeight) return scrollable();
  const fits = (px) => {
    text.style.fontSize = px + 'px';
    return box.scrollHeight <= box.clientHeight + 1 && text.scrollHeight <= text.clientHeight + 1;
  };
  // CSS の大きさが上限。入らなければ、12pxから上限の間で入るいちばん大きい大きさを二分探索で探す
  let hi = parseFloat(getComputedStyle(text).fontSize),
    lo = 12;
  if (fits(hi)) {
    text.style.fontSize = '';
    return scrollable();
  }
  // CSS の大きさで入らないときだけ、札を詰める決まり（配信画面の squeezed）にしてから大きさを探す。
  // 詰めるかどうかを画面の高さではなく文が入るかで決めるので、高い画面ほど文が小さくなる段差ができない
  box.classList.add('squeezed');
  if (fits(hi)) {
    text.style.fontSize = '';
    return scrollable();
  }
  while (hi - lo > 0.2) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  text.style.fontSize = lo + 'px';
  scrollable();
}
// 文が送れる枠になったときは、下端をぼかして下向きの印を出し、続きがあると分かるようにする（最後まで送ると消す）
function promptCue() {
  const text = $('prompt-text'),
    box = text.closest('.yomi-front'),
    scrolls = text.hasAttribute('tabindex'),
    more = scrolls && text.scrollTop + text.clientHeight < text.scrollHeight - 1;
  let cue = $('prompt-more');
  if (!cue && scrolls) {
    cue = document.createElement('span');
    cue.id = 'prompt-more';
    cue.className = 'prompt-more';
    cue.setAttribute('aria-hidden', 'true');
    const icon = document.createElement('span');
    icon.className = 'material-symbols-outlined';
    icon.textContent = 'expand_more';
    cue.append(icon);
    box.append(cue);
    icons();
  }
  text.classList.toggle('more', more);
  // ぼかしは文の欄には掛けず（掛けるとフォーカスの枠まで消える）、文の下端に重ねた札の色のグラデーションで見せる
  if (more) {
    const fade = parseFloat(getComputedStyle(text).fontSize) * 1.4;
    box.style.setProperty(
      '--fade-top',
      text.offsetTop + text.clientTop + text.clientHeight - fade + 'px',
    );
    box.style.setProperty('--fade-left', text.offsetLeft + text.clientLeft + 'px');
    box.style.setProperty('--fade-w', text.clientWidth + 'px');
    box.style.setProperty('--fade-h', fade + 'px');
  }
  if (!cue) return;
  cue.hidden = !more;
  if (!more) return;
  // 印は札の下の余白（残り秒数の合図のためにいつもあけてある）の左端、文の左にそろえて置く。
  // 右の残り秒数の文字にも、下端の帯にも、余白より上の音声のクレジットにも重ねない。
  // 余白が印と帯の高さより狭いときは、印を余白の上端にそろえる（帯に少しかかっても、上のクレジットや文には重ねない）
  const pad = parseFloat(getComputedStyle(box).paddingBottom) || 0,
    bar = parseFloat(getComputedStyle(box.querySelector('.card-timeout-bar')).height) || 4,
    size = cue.offsetHeight || 20,
    room = pad - bar - size,
    credit = $('prompt-credit');
  let top = box.clientHeight - pad + Math.max(room / 2, 0);
  // クレジットの下端は端数まで測る（offsetTop などの整数に丸めると、1px未満だけ重なることがある）
  if (credit.textContent)
    top = Math.max(
      top,
      credit.getBoundingClientRect().bottom - box.getBoundingClientRect().top - box.clientTop,
    );
  cue.style.top = top + 'px';
  cue.style.left = text.offsetLeft + text.clientLeft + 'px';
  // 細い画面では残り秒数の合図が左まで届くことがある。重なるときは印を出さない（下端のぼかしで続きが分かる）
  const timeout = $('card-timeout');
  if (timeout.hidden) return;
  const a = cue.getBoundingClientRect(),
    b = $('card-timeout-text').getBoundingClientRect();
  cue.hidden =
    b.width > 0 && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}
$('prompt-text').addEventListener('scroll', promptCue, { passive: true });
// 札の大きさだけでなく、文の欄の大きさ（はみ出す・縮む）が変わったときも合わせ直す
const promptObserver = new ResizeObserver(() => fitPrompt());
promptObserver.observe($('yomi-flip'));
promptObserver.observe($('prompt-text'));
// Webフォントが読み込まれると文字の幅が変わるので、読み札と順位表を合わせ直す
const refit = () => (fitPrompt(), fitPlayers());
document.fonts?.addEventListener?.('loadingdone', refit);
document.fonts?.ready.then(refit);
// スマホでは読み札が上に貼りつくので、キーボードで移った札がその下に隠れないよう高さぶん空ける
new ResizeObserver(() => {
  const yomi = $('yomi-flip').closest('.yomi');
  document.documentElement.style.scrollPaddingTop =
    getComputedStyle(yomi).position === 'sticky' && yomi.offsetHeight
      ? yomi.offsetHeight + 8 + 'px'
      : '';
}).observe($('yomi-flip').closest('.yomi'));
function flipYomi(back, instant) {
  const flip = $('yomi-flip');
  if (instant || still()) {
    flip.classList.add('no-anim');
    flip.classList.toggle('is-back', back);
    flip.offsetWidth;
    flip.classList.remove('no-anim');
  } else flip.classList.toggle('is-back', back);
}
function renderPlayers(b) {
  const host = !!b.players.find((p) => p.id === playerId)?.host;
  if (host && b.phase !== 'ended') icons();
  const sorted = [...b.players].sort((a, b) => b.score - a.score),
    sig = JSON.stringify([playerId, b.phase === 'ended', sorted]);
  if (sig === playersSig) return;
  playersSig = sig;
  $('players').style.setProperty('--rows', Math.ceil(b.players.length / 2));
  $('players').style.setProperty('--rows3', Math.ceil(b.players.length / 3));
  // 主催者の画面では全行に退出ボタンの枠をとり、名前の幅を行ごとにそろえる
  $('players').classList.toggle('hosting', host && b.phase !== 'ended');
  // 作り直しの前に、退出ボタンにあったフォーカスの行を覚えておく
  const active = document.activeElement,
    rows = [...$('players').children],
    was = active?.classList.contains('kick') ? active.closest('.player') : null,
    wasAt = rows.indexOf(was);
  $('players').replaceChildren();
  for (const p of sorted) {
    const el = document.createElement('span');
    el.className = 'player' + (p.id === playerId ? ' me' : '');
    el.dataset.id = p.id;
    el.style.setProperty('--pc', colorOf(p.id));
    const name = document.createElement('span');
    name.className = 'player-name';
    const text = document.createElement('span');
    text.className = 'pname';
    text.textContent = p.name;
    // 主催者の印。2列で狭いときは見た目だけ外す（読み上げには残す）
    if (p.host) {
      const crown = document.createElement('span');
      crown.className = 'crown';
      crown.textContent = '♛ ';
      text.prepend(crown);
    }
    name.append(text);
    // 切断の印は名前の省略に巻き込まれないよう、別の縮まない印にする
    if (!p.connected) {
      el.classList.add('disconnected');
      name.append(markFor('offline-mark', 'wifi_off', '（切断）'));
    }
    const score = document.createElement('b');
    score.className = 'score';
    const unit = document.createElement('span');
    unit.className = 'unit';
    unit.textContent = '枚';
    score.append(p.score, unit);
    el.append(chipFor(p.id), name, score);
    // 主催者だけに、ほかの参加者を退出させるボタンを出す
    if (host && !p.host && b.phase !== 'ended') {
      const kick = document.createElement('button');
      kick.type = 'button';
      kick.className = 'kick';
      kick.setAttribute('aria-label', `${p.name}さんを退出させる`);
      kick.append(markFor('kick-mark', 'person_remove', '退出'));
      kick.onclick = () => {
        if (
          confirm(
            `${p.name}さんを退出させますか？この対戦には再参加できなくなります（主催者と同じ通信環境のゲストを除く）`,
          )
        )
          send({ type: 'kick', playerId: p.id });
      };
      el.append(kick);
    }
    $('players').append(el);
  }
  fitPlayers();
  // 同じ人の退出ボタンへ戻す。その人が抜けたときは同じ位置の行、なければ参加者の欄へ
  if (!was) return;
  const now = [...$('players').children],
    row = now.find((r) => r.dataset.id === was.dataset.id),
    next =
      row?.querySelector('.kick') ||
      now
        .slice(wasAt)
        .concat(now.slice(0, wasAt).reverse())
        .map((r) => r.querySelector('.kick'))
        .find(Boolean);
  (next || $('players')).focus({ preventScroll: !next });
}
// 配信画面では、順位表が枠からはみ出す間だけ「名前2行→1行→詰める→さらに詰める→2列→2列で詰める」と段階を上げる。
// 毎回いちばん読みやすい段階から測り直すので、同じ大きさなら同じ段階に落ち着く（行き来しない）
function fitPlayers() {
  const list = $('players'),
    n = list.children.length,
    measure = document.body.classList.contains('stream-mode') && !$('game').hidden,
    big = measure && $('game').classList.contains('big-deck'),
    game = $('game');
  // 札が多い配信画面では、行の上下の余白を詰めない段階（詰める前・2列）を使わない。読み札の文の長さで
  // 詰めるかどうかを変えると、札ごとに順位表の位置と行の高さが変わってしまうので、画面の大きさと人数だけで段階が決まるようにする
  const steps = measure
    ? big
      ? ['', 'line', 'tight', 'two tight']
      : ['', 'line', 'many', 'tight', 'two', 'two tight']
    : [n > 8 ? 'many' : ''];
  // 札が多い配信画面で2列で詰めても入らないときは、左の列が広ければ3列にして全員を見せる（見ている人は送れない）
  if (big) steps.push('three tight');
  const apply = (step) => {
    list.dataset.count = step && step !== 'line' ? 'many' : '';
    list.classList.toggle('one-line', step === 'line');
    list.classList.toggle('tight', step.endsWith('tight'));
    list.classList.toggle('two-col', /^(two|three)/.test(step));
    list.classList.toggle('three-col', step.startsWith('three'));
  };
  // 札が多い配信画面では、端数で最後の行の下の縁が1〜2pxほど切れるときも入っていないとみなす
  const over = () =>
      Math.max(0, ...[...list.children].map((r) => r.getBoundingClientRect().bottom)) -
      list.getBoundingClientRect().bottom,
    fits = () => list.scrollHeight <= list.clientHeight + 1 && (!big || over() <= 0.5);
  list.style.minHeight = '';
  list.style.marginTop = '';
  game.classList.remove('snug');
  let at = 0,
    room = 0;
  for (; at < steps.length; at++) {
    // 3列は1列が110px以上とれるときだけ（名前が読めなくなるほど細くしない）
    if (steps[at].startsWith('three') && list.clientWidth < 330) {
      at--;
      break;
    }
    apply(steps[at]);
    if (!measure || fits()) break;
    room = list.clientHeight;
  }
  at = Math.min(at, steps.length - 1);
  if (!big) return;
  // 3列にしたときは、2列のときの順位表の高さのままにして、読み札の欄は広げない。
  // 広げると、2列で入る高さに変わったところで読み札の文が急に小さくなる段差ができる
  if (steps[at].startsWith('three')) list.style.minHeight = room + 'px';
  if (fits()) return;
  // いちばん詰めても入らないとき（高さの低い窓で知らせと音声のクレジットが出ているときなど）は、「もう一度聞く」を見た目だけ隠し、
  // 順位表をその場所まで上へ広げる（隠したボタンは押せない。配信をやめる（Esc）と戻る）。読み札の欄の大きさは変えないので、
  // 文の大きさは隠す前と同じまま（高さが1px変わって隠すかどうかが変わっても、文が急に大きく・小さくならない）
  const replay = $('replay');
  if (replay.hidden || fits()) return;
  // 端数で1〜3pxほど足りないだけなら、隠さずに順位表の上の余白を削って収める（空きを35pxも残して隠さない）
  const short = Math.max(list.scrollHeight - list.clientHeight - 1, over());
  if (short > 0 && short <= 3) {
    const mt = parseFloat(getComputedStyle(list).marginTop);
    list.style.marginTop = mt - Math.ceil(short) + 'px';
    if (fits()) return;
    list.style.marginTop = '';
  }
  // （キーボードで「もう一度聞く」を選んでいる間は隠さない。マウスで押しただけの焦点は数えない）
  if (replay.matches(':focus-visible')) return;
  const shift = list.getBoundingClientRect().top - replay.getBoundingClientRect().top,
    rest = list.offsetHeight;
  if (shift <= 0) return;
  game.classList.add('snug');
  list.style.marginTop = parseFloat(getComputedStyle(list).marginTop) - shift + 'px';
  list.style.minHeight = rest + shift + 'px';
}
addEventListener('resize', fitPlayers);
// マウスで押したあとの焦点が外れたら、隠すかどうかをはかり直す
$('replay').addEventListener('blur', () => fitPlayers());
// 期限の知らせや文言の行が出るなどして順位表の枠の高さが変わったときも、次の描画の前にはかり直す
let playersFrame = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(playersFrame);
  playersFrame = requestAnimationFrame(fitPlayers);
}).observe($('players'));
// お手つきの印は名前の前に置く（行の幅や色の帯は変えない）
function syncLocks(b) {
  for (const el of $('players').children) {
    const p = b.players.find((x) => x.id === el.dataset.id),
      on = !!p?.lockedOut && b.phase === 'play';
    el.classList.toggle('locked', on);
    const mark = el.querySelector('.lock-mark');
    if (!on) {
      mark?.remove();
      continue;
    }
    if (mark) continue;
    el.querySelector('.player-name').prepend(markFor('lock-mark', 'block', '（お手つき中）'));
  }
}
// アイコンと、フォントが読めるまで見える短い文字の組
function markFor(className, iconName, label) {
  const m = document.createElement('span'),
    icon = document.createElement('span'),
    text = document.createElement('span');
  m.className = className;
  icon.className = 'material-symbols-outlined';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = iconName;
  text.className = 'mark-label';
  text.textContent = label;
  m.append(icon, text);
  return m;
}
function toast(nodes, color) {
  const el = $('take-toast');
  el.replaceChildren(...nodes);
  el.style.setProperty('--pc', color);
  el.hidden = false;
  el.getAnimations().forEach((a) => a.cancel());
  el.animate(
    still()
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [
          { opacity: 0, transform: 'translateY(-12px) scale(0.92)' },
          { opacity: 1, transform: 'translateY(0) scale(1)' },
        ],
    { duration: still() ? 120 : 260, easing: 'cubic-bezier(.2,.8,.2,1)' },
  );
  clearTimeout(takeTimer);
  takeTimer = setTimeout(() => {
    el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150 }).onfinish = () => {
      el.hidden = true;
    };
  }, 1800);
}
// だれも取れずに次の札へ進んだことを知らせる
function showSkip(skip) {
  const message =
    skip.reason === 'timeout' ? '時間切れのため次の札へ' : '全員お手つきのため次の札へ';
  $('take-live').textContent = liveNow = message;
  const rest = document.createElement('span');
  rest.className = 'toast-rest';
  rest.textContent = message;
  toast([rest], 'var(--muted)');
}
function showTake(t, b) {
  const p = b.players.find((x) => x.id === t.player),
    card = b.board.find((c) => c.id === t.card),
    button = $('board').querySelector(`[data-id="${t.card}"]`);
  if (!p || !card) return;
  const color = colorOf(p.id),
    message = `${who(p)}が『${card.kana}』の札をとった！`;
  $('take-live').textContent = liveNow = message;
  const name = document.createElement('span'),
    rest = document.createElement('span');
  name.className = 'toast-name';
  const mine = p.id === playerId;
  name.textContent = mine ? 'あなた' : p.name;
  rest.className = 'toast-rest';
  rest.textContent = `${mine ? '' : 'さん'}が『${card.kana}』の札をとった！`;
  toast([name, rest], color);
  if (!button) return;
  button.querySelector('.take-badge')?.remove();
  const badge = document.createElement('span');
  badge.className = 'take-badge';
  badge.textContent = `${seat(p.id) + 1} ${who(p)}`;
  button.append(badge);
  button.style.setProperty('--pc', color);
  button.classList.remove('taken');
  button.classList.add('took');
  const hide = () => {
    button.classList.remove('took');
    badge.remove();
    button.classList.toggle('taken', game.taken.includes(button.dataset.id));
  };
  const row = $('players').querySelector(`[data-id="${p.id}"]`);
  // 札が届いてから順位表を並べ替え、スコアを増やす
  const land = () => {
    if (holdPlayers === t) {
      holdPlayers = null;
      renderPlayers(game);
    }
    pulse();
  };
  const pulse = () => {
    const row = $('players').querySelector(`[data-id="${p.id}"]`);
    const score = row?.querySelector('.score');
    if (!score || still()) return;
    score.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(1.35)' }, { transform: 'scale(1)' }],
      {
        duration: 420,
        easing: 'cubic-bezier(.2,.8,.2,1)',
      },
    );
    const plus = document.createElement('span');
    plus.className = 'plus-one';
    plus.textContent = '+1';
    row.append(plus);
    plus.animate(
      [
        { opacity: 0, transform: 'translateY(6px)' },
        { opacity: 1, transform: 'translateY(-6px)', offset: 0.25 },
        { opacity: 0, transform: 'translateY(-28px)' },
      ],
      { duration: 900, easing: 'ease-out' },
    ).onfinish = () => plus.remove();
  };
  if (still()) {
    setTimeout(hide, 1200);
    return;
  }
  holdPlayers = t;
  setTimeout(() => holdPlayers === t && land(), 2500);
  button.animate(
    [{ transform: 'scale(1)' }, { transform: 'scale(1.12)' }, { transform: 'scale(1)' }],
    {
      duration: 320,
      easing: 'cubic-bezier(.2,.8,.2,1)',
    },
  );
  setTimeout(() => {
    const from = button.getBoundingClientRect(),
      target = (row?.querySelector('.chip') || row)?.getBoundingClientRect();
    if (!target || !from.width || !button.isConnected) {
      hide();
      return land();
    }
    const clone = button.cloneNode(true);
    clone.removeAttribute('id');
    clone.className = 'fly-card';
    clone.setAttribute('aria-hidden', 'true');
    clone.tabIndex = -1;
    for (const sel of ['b', '.take-badge'])
      clone.querySelector(sel).style.fontSize = getComputedStyle(
        button.querySelector(sel),
      ).fontSize;
    Object.assign(clone.style, {
      left: from.left + 'px',
      top: from.top + 'px',
      width: from.width + 'px',
      height: from.height + 'px',
    });
    document.body.append(clone);
    hide();
    const dx = target.left + target.width / 2 - (from.left + from.width / 2),
      dy = target.top + target.height / 2 - (from.top + from.height / 2),
      scale = Math.max(0.12, Math.min(1, (target.height * 1.6) / from.height));
    clone.animate(
      [
        { transform: 'translate(0, 0) scale(1)', opacity: 1 },
        {
          transform: `translate(${dx * 0.5}px, ${dy * 0.5 - 40}px) scale(${(1 + scale) / 2})`,
          opacity: 1,
          offset: 0.5,
        },
        { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, opacity: 0.2 },
      ],
      { duration: 700, easing: 'cubic-bezier(.5,0,.3,1)' },
    ).onfinish = () => {
      clone.remove();
      land();
    };
  }, 450);
}
function focusResults(h) {
  const active = document.activeElement;
  if (!active || active === document.body || $('game').contains(active))
    h.focus({
      preventScroll: document.body.classList.contains('stream-mode'),
      focusVisible: false,
    });
}
function renderResults(b) {
  const results = $('results');
  if (results.dataset.room === roomId) return;
  results.dataset.room = roomId;
  icons();
  const max = Math.max(0, ...b.players.map((p) => p.score)),
    winners = b.players.filter((p) => p.score === max);
  const h = document.createElement('h2');
  h.tabIndex = -1;
  // 1枚も読まないうちに終わった対戦は、順位を出さずに取りやめとして伝える
  // cancelled: the host ended it. notStarted (or round 0): it expired before the first card.
  if (b.cancelled || (b.notStarted ?? !b.round)) {
    const message = b.cancelled
      ? '主催者が対戦を取りやめました'
      : '対戦が始まらないまま、有効期限が切れました';
    h.textContent = message;
    const note = document.createElement('p');
    note.textContent = '招待URLは使えなくなりました';
    results.replaceChildren(h, note);
    focusResults(h);
    $('take-live').textContent = message;
    return;
  }
  // だれも取らなかったときや大人数の同点は、名前を並べずに結果だけを書く
  const draw = !max
    ? '引き分け（だれも札をとりませんでした）'
    : winners.length > 3
      ? `${winners.length}人が同点で引き分け`
      : '';
  // 名前の途中で折り返さないよう、名前ごとにまとめる
  if (draw) h.textContent = draw;
  else
    winners.forEach((w, i) => {
      if (i) h.append(' ＆ ');
      const n = document.createElement('span');
      n.className = 'win-name';
      n.textContent = w.name;
      h.append(n);
      if (i === winners.length - 1) h.append(' の勝ち！');
    });
  const p = document.createElement('p');
  p.textContent = `最多 ${max}枚${b.reason === 'expired' ? '・有効期限切れ' : ''}・招待URLは使えなくなりました。結果は10分後に削除されます`;
  const list = document.createElement('ol');
  list.className = 'ranking';
  list.dataset.count = b.players.length > 8 ? 'many' : '';
  const sorted = [...b.players].sort((a, b) => b.score - a.score);
  sorted.forEach((x, i) => {
    const li = document.createElement('li'),
      rank = sorted.findIndex((y) => y.score === x.score) + 1;
    li.className = max && x.score === max ? 'win' : '';
    li.style.setProperty('--pc', colorOf(x.id));
    const r = document.createElement('span');
    r.className = 'rank';
    r.textContent = `${rank}位`;
    const name = document.createElement('span');
    name.className = 'rank-name';
    name.textContent = x.id === playerId ? `${x.name}（あなた）` : x.name;
    const score = document.createElement('b');
    score.textContent = `${x.score}枚`;
    li.append(chipFor(x.id), r, name, score);
    if (li.className) {
      const icon = document.createElement('span');
      icon.className = 'material-symbols-outlined trophy';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = 'emoji_events';
      r.prepend(icon);
    }
    list.append(li);
    if (!still() && document.body.classList.contains('stream-mode'))
      li.animate(
        [
          { opacity: 0, transform: 'translateY(18px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ],
        {
          duration: 420,
          delay: 500 + (sorted.length - 1 - i) * 250,
          easing: 'cubic-bezier(.2,.8,.2,1)',
          fill: 'backwards',
        },
      );
  });
  results.replaceChildren(h, p, list);
  focusResults(h);
  const win =
    draw ||
    winners.map((x) => (x.id === playerId ? 'あなた' : `${x.name}さん`)).join('と') + 'の勝ち';
  $('take-live').textContent = `${liveNow ? liveNow + ' ' : ''}対戦終了、${win}です`;
}
function renderGame(b) {
  const first = !game || seenTake === undefined,
    before = first ? null : game.phase;
  if (before && before !== b.phase && $('game-message').dataset.note) hostNote('');
  liveNow = '';
  game = b;
  clockSkew = b.serverNow - Date.now();
  const me = b.players.find((p) => p.id === playerId);
  $('game').hidden = false;
  $('start-game').hidden = !(me?.host && b.phase === 'lobby');
  $('end-game').hidden = !(me?.host && b.phase !== 'ended');
  $('invite-row').hidden = b.phase !== 'lobby';
  const take = b.lastTake ? `${b.lastTake.round}:${b.lastTake.at}` : '',
    newTake = !first && take && take !== seenTake;
  const titles = {
    lobby: ['待機中', 'みんなを待っています', '準備はいい？', 'みんなの準備ができたらスタート'],
    memorize: ['記憶タイム', '札の場所を覚えよう', '記憶タイム', '札は対戦中も同じ場所に並びます'],
    play: [
      '対戦中',
      'ことばを聞いて、札をとろう',
      '読み札',
      b.prompt?.text || '次の読み札を待っています…',
    ],
    ended: [
      '結果',
      '対戦が終了しました',
      'おつかれさまでした',
      '招待URLは使えなくなりました。結果は10分後に削除されます',
    ],
  };
  const t = titles[b.phase];
  setText('game-phase', t[0]);
  setText('game-title', t[1]);
  const fresh = lastRound !== b.round || !b.prompt;
  if (fresh && b.prompt) flipYomi(true, true);
  setText('prompt-label', t[2]);
  // 配信画面で札が多いときは、対戦中の見出し（読み札）を見た目だけ外す（場面は上の見出しで分かる）
  $('game').dataset.phase = b.phase;
  // 次の札では、前の札で送った位置を戻す
  if ($('prompt-text').textContent !== t[3]) $('prompt-text').scrollTop = 0;
  setText('prompt-text', t[3]);
  const len = t[3].length;
  $('prompt-text').className = len > 70 ? 'len-l' : len > 30 ? 'len-m' : '';
  $('prompt-text').classList.toggle('spaced', /\s/.test(t[3]));
  fitPrompt();
  setText('yomi-back-label', b.phase === 'play' ? '次の読み札' : b.phase === 'ended' ? t[2] : t[3]);
  $('replay').hidden = !(b.phase === 'play' && b.prompt);
  setText('prompt-credit', b.prompt?.credit || '');
  const board = $('board');
  if (board.dataset.room !== roomId) {
    board.replaceChildren();
    board.dataset.room = roomId;
    $('game').classList.toggle('big-deck', b.board.length > 30);
    $('game').classList.toggle('many-cards', b.board.length > 24);
    for (const c of b.board) {
      const button = document.createElement('button');
      button.dataset.id = c.id;
      button.setAttribute('aria-label', `${c.kana}の札`);
      const image = document.createElement('img');
      image.src = c.image;
      image.alt = '';
      const label = document.createElement('b');
      label.textContent = c.kana;
      button.append(image, label);
      button.onclick = () => {
        if (button.getAttribute('aria-disabled') === 'true') return;
        tapped = button;
        send({ type: 'tap', card: c.id, round: game.round });
      };
      board.append(button);
    }
    requestAnimationFrame(fitBoard);
  }
  // 読み札の合間は aria-disabled にしてフォーカスを保つ。とられた札だけ本当に無効にする
  let lost = null;
  const buttons = [...board.children];
  for (const button of buttons) {
    const gone = b.taken.includes(button.dataset.id);
    if (!button.classList.contains('took')) button.classList.toggle('taken', gone);
    if (gone && document.activeElement === button) lost = button;
    button.disabled = gone;
  }
  connState = 'open';
  lockBoard(b);
  if (lost) {
    const i = buttons.indexOf(lost),
      next = buttons
        .filter((x) => !x.disabled)
        .sort((x, y) => Math.abs(buttons.indexOf(x) - i) - Math.abs(buttons.indexOf(y) - i))[0];
    next?.focus({ preventScroll: true });
  }
  if (first) seenTake = take;
  else if (newTake) {
    seenTake = take;
    showTake(b.lastTake, b);
  }
  if (b.players.some((p) => p.lockedOut || !p.connected)) icons();
  cardCue(b);
  const skip = b.lastSkip
    ? `${roomId}:${b.lastSkip.round}:${b.lastSkip.reason}:${b.lastSkip.at ?? ''}`
    : '';
  if (first) seenSkip = skip;
  else if (skip && skip !== seenSkip) {
    seenSkip = skip;
    showSkip(b.lastSkip);
  }
  if (!holdPlayers) renderPlayers(b);
  // 読み札が変わったらお手つきの印はすぐ外す（得点の並べ替えを待たない）
  syncLocks(b);
  // 場面が変わると招待URLの行が消えるなどして順位表の高さが変わるので、毎回はかり直す
  fitPlayers();
  if (fresh) {
    // 主催者あての知らせは、8秒か場面が変わるまで残す
    if (lastRound !== b.round && !$('game-message').dataset.note) setText('game-message', '');
    lastRound = b.round;
    stopSound();
    if (b.prompt) {
      requestAnimationFrame(() => flipYomi(false));
      readPrompt();
    } else flipYomi(true, first);
  }
  if (first && !$('game').contains(document.activeElement))
    $('game-title').focus({ preventScroll: true, focusVisible: false });
  if (before === 'lobby' && b.phase !== 'lobby' && b.phase !== 'ended') startView();
  $('results').hidden = b.phase !== 'ended';
  $('game').classList.toggle('ended', b.phase === 'ended');
  $('leave-room').hidden = b.phase !== 'ended';
  if (b.phase === 'ended') {
    renderResults(b);
    stopSound();
  }
}
// 接続状態（'open' | 'reconnecting' | 'closed'）。接続が切れている間は札を押せない表示にする
let connState = 'open';
function setConnectionState(state) {
  if (state === connState) return;
  connState = state;
  if (game) lockBoard(game);
}
function lockBoard(b) {
  const offline = connState !== 'open' && b.phase !== 'ended',
    blocked = offline || b.phase !== 'play' || !b.prompt || !!b.lockedOut;
  for (const button of $('board').children)
    button.setAttribute('aria-disabled', String(!button.disabled && blocked));
  $('game').classList.toggle('offline', offline);
  $('conn-note').hidden = !offline;
  $('game').classList.toggle('locked', !offline && !!b.lockedOut && b.phase === 'play');
  $('lock-note').hidden = offline || !(b.lockedOut && b.phase === 'play');
}
// 対戦が始まったら読み札と札を見える位置に出し、フォーカスを最初の札へ移す
function startView() {
  const yomi = document.querySelector('.yomi'),
    top = yomi.getBoundingClientRect().top;
  if (!document.body.classList.contains('stream-mode') && (top < 0 || top > innerHeight * 0.5))
    yomi.scrollIntoView({ behavior: motion(), block: 'start' });
  const active = document.activeElement;
  if (active === document.body || active === $('start-game') || active === $('game-title'))
    $('board')
      .querySelector('button:not(:disabled)')
      ?.focus(
        document.body.classList.contains('stream-mode')
          ? { preventScroll: true, focusVisible: false }
          : { preventScroll: true },
      );
}
// 30秒だれも取らないと札が飛ばされるので、最後の5秒を読み札に出す
let cueAt = 0;
function cardCue(b) {
  const at = b.phase === 'play' && b.prompt ? b.cardTimeoutAt || 0 : 0;
  if (at === cueAt) return;
  cueAt = at;
  if (!$('card-timeout').hidden) {
    $('card-timeout').hidden = true;
    promptCue();
  }
  tickCue();
}
function tickCue() {
  const box = $('card-timeout'),
    left = cueAt - (Date.now() + clockSkew);
  if (!cueAt || left <= 0 || left > 5000) {
    // 合図と重なって隠した続きの下向きの印を戻す
    if (!box.hidden) {
      box.hidden = true;
      promptCue();
    }
    return;
  }
  setText('card-timeout-text', `あと${Math.ceil(left / 1000)}秒で次の札へ`);
  if (!box.hidden) return;
  box.hidden = false;
  promptCue();
  // 読み上げは札ごとに1回だけ（毎秒は読まない）
  const live = $('take-live'),
    say = `あと${Math.ceil(left / 1000)}秒で次の札へ`;
  live.textContent = '';
  requestAnimationFrame(() => (live.textContent = say));
  const bar = box.querySelector('.card-timeout-bar');
  bar.getAnimations().forEach((a) => a.cancel());
  if (!still())
    bar.animate([{ transform: `scaleX(${left / 5000})` }, { transform: 'scaleX(0)' }], {
      duration: left,
      fill: 'forwards',
    });
}
setInterval(tickCue, 250);
setInterval(() => {
  if (!game) return;
  if (roomId && game.phase !== 'ended' && socket?.readyState !== 1)
    setConnectionState(socket && socket.readyState === 0 ? 'reconnecting' : 'closed');
  // 招待URLの期限（対戦を始めると、対戦の終わりまでのびる）。期限が来ると対戦はそこで終わる
  const now = Date.now() + clockSkew,
    expiry = game.expiresAt ?? game.expires,
    left = expiry - now,
    running = game.phase === 'memorize' || game.phase === 'play',
    soon = running && left > 0 && left <= 120000,
    end =
      game.phase === 'memorize'
        ? game.deadline
        : game.phase === 'play'
          ? Math.min(game.gameEnd || Infinity, expiry || Infinity)
          : expiry;
  const seconds = Math.max(0, Math.ceil((end - now) / 1000));
  // 制限時間のない対戦では招待URLの有効期限ではなく残りの札数を出す。期限が先に来そうなら残り時間に切り替える
  const clock = game.phase === 'memorize' || (game.phase === 'play' && (game.gameEnd || soon));
  $('timer').classList.toggle('wide-text', !clock && game.phase !== 'ended');
  setText(
    'timer',
    game.phase === 'ended'
      ? '終了'
      : clock
        ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
        : game.phase === 'play'
          ? `残り ${game.board.length - game.taken.length}枚`
          : `招待URLはあと${Math.ceil(seconds / 60)}分有効`,
  );
  // 期限の2分前からは、対戦が途中で終わることを文言の行で知らせる。
  // 分が変わったときは上書きし、ほかの知らせで消えたあとは空いたときに出し直す
  const msg = $('game-message'),
    warn = soon
      ? `招待URLの期限まであと${Math.ceil(left / 60000)}分です。期限になると対戦が終わります`
      : '';
  if (warn !== expiryNote ? warn || msg.textContent === expiryNote : warn && !msg.textContent)
    gameMessage(warn);
  expiryNote = warn;
  // 待機中に期限が近いときは、スタートの近くに書いておく
  const hint =
    game.phase === 'lobby' && left > 0 && left <= 600000
      ? game.players.find((p) => p.id === playerId)?.host
        ? `招待URLの期限まであと${Math.ceil(left / 60000)}分です。期限までにスタートすると、対戦の終わりまで期限がのびます`
        : `招待URLの期限まであと${Math.ceil(left / 60000)}分です。期限までにスタートしないと、この部屋は使えなくなります`
      : '';
  setText('expiry-hint', hint);
  $('expiry-hint').hidden = !hint;
  setText('yomi-count', game.phase === 'memorize' ? String(seconds) : '');
}, 250);
$('voicevox').onchange = () => {
  const v = voices.find((v) => v.uuid === $('voicevox').value);
  $('voice-terms').replaceChildren();
  if (v) {
    const credit = document.createElement('span');
    credit.textContent = v.credit + ' ';
    const a = document.createElement('a');
    a.href = v.terms;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = '利用規約';
    $('voice-terms').append(credit, a);
  }
};
$('generate-voicevox').onclick = () =>
  act(async () => {
    signedIn();
    const gen = epoch,
      kana = selected,
      text = edit().text;
    const b = await api('/api/voicevox/generate', {
      method: 'POST',
      data: { text, uuid: $('voicevox').value },
    });
    guarded(gen);
    draft.edits[kana].audio = b.url;
    draft.edits[kana].credit = b.credit;
    draft.edits[kana].audioText = text;
    persist();
    updateInputs();
    notice('音声を生成しました。「この札を保存」で反映します');
  });
$('generate-local').onclick = () =>
  act(async () => {
    signedIn();
    const gen = epoch,
      kana = selected,
      text = edit().text;
    if (!text?.trim()) throw new Error('ことばを入力してください');
    $('cancel-local').hidden = false;
    try {
      const { wav, credit } = await generateLocal(
        text,
        (msg) => ($('local-status').textContent = msg),
      );
      guarded(gen);
      const url = (
        await api('/api/upload/audio', {
          method: 'POST',
          raw: new Blob([wav], { type: 'audio/wav' }),
        })
      ).url;
      guarded(gen);
      draft.edits[kana].audio = url;
      draft.edits[kana].audioText = text;
      draft.edits[kana].credit = credit;
      persist();
      updateInputs();
      notice('この端末でつくった音声を保存しました');
    } finally {
      $('cancel-local').hidden = true;
    }
  });
$('cancel-local').onclick = cancelLocal;
async function authChanged() {
  const id = clerk?.user?.id || null;
  if (id === account) return;
  persist();
  epoch++;
  cancelLocal();
  if (recorder?.state === 'recording') recorder.stop();
  stopSound();
  account = id;
  restore();
  $('cloud-list').replaceChildren();
  $('more-cloud').hidden = true;
  $('login').hidden = !!account;
  $('logout').hidden = !account;
  $('auth-status').textContent = account
    ? clerk.user.firstName || 'ログイン中'
    : 'ログインしてつくろう';
  if (account) listCloud().catch(error);
}
async function init() {
  $('auth-status').textContent = 'ログイン設定を確認中…';
  restore();
  if (location.hash === '#table-play') {
    syncTable();
    openTable();
    // The browser's own fragment navigation can drop focus to <body> after load.
    if (document.readyState !== 'complete')
      window.addEventListener(
        'load',
        () => document.activeElement === document.body && openTable(),
        { once: true },
      );
  }
  const params = new URLSearchParams(location.search),
    room = params.get('room');
  if (params.get('view') === 'stream') streamPref = true;
  if (room) {
    // 招待URLで来た人には名前と参加ボタンだけを見せる
    document.body.classList.add('room-view', 'invite-landing');
    switchTab(true);
    $('room-url').value = location.href;
    $('setup-title').textContent = '対戦に参加';
    $('join-room').classList.replace('quiet', 'primary');
    $('player-name').focus();
    notice('名前を入力して「対戦に参加する」を押してください');
    if (savedResume(room)) act(() => resumeRoom(room));
    else probeRoom(room);
  }
  try {
    const config = await api('/api/config');
    appConfig = config;
    if (!config.clerkKey) {
      $('auth-status').textContent = 'ログインの準備中';
      notice(
        '閲覧・おためし編集はできます。クラウド保存と対戦作成は、ログインの準備ができてからご利用ください',
      );
    } else {
      clerk = await loadClerk(config);
      $('login').onclick = () => {
        try {
          clerk.openSignIn();
        } catch (e) {
          error(e);
        }
      };
      $('logout').onclick = () => clerk.signOut();
      $('login').hidden = !!clerk.user;
      $('auth-status').textContent = clerk.user ? 'ログイン中' : 'ログインしてつくろう';
      clerk.addListener(() => authChanged().catch(error));
      await authChanged();
    }
    const v = await api('/api/voicevox/voices');
    voices = v.voices;
    for (const voice of voices) $('voicevox').add(new Option(voice.name, voice.uuid));
    $('voicevox-box').hidden = !(v.ready && voices.length);
    const local = await api('/api/tts/config');
    $('generate-local').hidden = !local.ready;
    $('local-status').textContent = local.ready ? '初回は大きなデータのダウンロードがあります' : '';
  } catch (e) {
    error(e);
    $('auth-status').textContent = '接続・設定を確認してください';
  }
}
window.addEventListener('beforeunload', () => {
  persist();
  stopSound();
});
// 覚える時間・対戦中に閉じかけたら確認する（戻っても同じ参加者として再接続できる）
window.addEventListener('beforeunload', (e) => {
  if (socket?.readyState === 1 && (game?.phase === 'memorize' || game?.phase === 'play'))
    e.preventDefault();
});
init();
