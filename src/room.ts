import { DurableObject } from 'cloudflare:workers';
import {
  assert,
  body,
  DECK_BODY_MAX,
  DECK_TOO_LARGE,
  HttpError,
  json,
  type Card,
  type Env,
  type Rules,
} from './types';
interface Player {
  id: string;
  name: string;
  score: number;
  host: boolean;
  ticket: string;
  joined: number;
  connected: boolean;
  /** SHA-256 of the player's resume token; the token itself only lives in the client's sessionStorage. */
  resume?: string;
  /** Identifies the current socket, so a late close from a replaced socket is ignored. */
  conn?: string;
  /** Round in which this player tapped a wrong card (お手つき); no taps until the next card. */
  lockedRound?: number;
  /** HMACs (RATE_SALT) of the addresses this player joined/resumed from, for a kick ban. */
  clients?: string[];
  /** HMAC of the signed-in user id, if any, for a kick ban. */
  user?: string;
}
interface Attachment {
  playerId: string;
  conn: string;
  lastTap: number;
  /** Last frame from the client other than auto-answered pings (or the accept time). */
  seen: number;
}
interface Room {
  owner: string;
  cards: Card[];
  rules: Rules;
  players: Player[];
  phase: 'lobby' | 'memorize' | 'play' | 'ended';
  created: number;
  expires: number;
  deadline: number;
  gameEnd: number;
  taken: string[];
  current?: string;
  round: number;
  nextAt: number;
  reason?: string;
  lastTake?: { card: string; player: string; round: number; at: number };
  /** When the current card was read (for CARD_TIMEOUT_MS). */
  readAt?: number;
  /** The last card that went untaken; it stays on the board but is not drawn again right away. */
  lastSkip?: { card: string; round: number; reason: 'allLocked' | 'timeout'; at: number };
  /** Players the host removed: their resume tokens are gone and /resume answers 403. */
  kicked?: string[];
  /** Account HMACs of removed players: /join from them answers 403 (room lifetime). */
  bannedUsers?: string[];
  /** Address HMACs of removed players (never the host's): /join from them answers 403. */
  bannedClients?: string[];
  /**
   * Addresses a removed player shared with someone seated before them (a classroom or family
   * Wi-Fi): no new seats from them, but seated players keep playing and can resume.
   */
  restrictedClients?: string[];
  /** Cards skipped in a row while nobody was connected (see EMPTY_SKIPS). */
  emptySkips?: number;
  /** No card is read until a player reconnects (everyone left mid-game). */
  paused?: boolean;
  /** Removals per shared address; the second one bans the address. */
  sharedKicks?: Record<string, number>;
}
/** A read card that nobody takes within this time is put back so the round cannot stall. */
export const CARD_TIMEOUT_MS = 30_000;
/** After a game ends only a results snapshot (names and scores) is kept, then deleted. */
export const FINAL_TTL_MS = 10 * 60_000;
interface Final {
  phase: 'ended';
  reason: string;
  cancelled: boolean;
  notStarted: boolean;
  rules: Rules;
  players: { id: string; name: string; score: number; host: boolean }[];
  taken: string[];
  round: number;
  endedAt: number;
  expiresAt: number;
}
/** Stored with the snapshot (never returned): SHA-256 resume tokens, so only players get it. */
type StoredFinal = Final & { tokens: Record<string, string> };
/** A socket with no frame from its client (message or auto-answered ping) for this long is dead. */
// Longer than Chrome's intensive throttling of hidden tabs (timers, so pings, once a minute).
export const IDLE_MS = 90_000;
/** While a game runs and someone is connected, the alarm also fires this often to find them. */
export const SWEEP_MS = 15_000;
/** Pause between a take/skip and the next card. */
const NEXT_CARD_MS = 1500;
/**
 * On start the room lives at least until the game can finish: the invite TTL only limits the
 * lobby. Time mode: memorize + duration. Other modes: one card timeout per card, between
 * MIN_PLAY_MS and MAX_PLAY_MS (bounded, so a room never lives forever).
 */
const MIN_PLAY_MS = 30 * 60_000;
const MAX_PLAY_MS = 2 * 60 * 60_000;
const EXPIRY_MARGIN_MS = 2 * 60_000;
/**
 * The expiry also slides while the game makes progress (a card read or taken, reading resumed
 * after a pause): it is kept at least this far ahead, so a slow game (skipped cards read again)
 * or a long pause does not expire mid-play.
 */
export const PLAY_EXTEND_MS = 10 * 60_000;
/** The sliding never goes past the end of the memorize time plus this (the room's hard bound). */
export const MAX_LIVE_PLAY_MS = 150 * 60_000;
/** After this many cards in a row go unread by anyone (nobody connected), reading pauses. */
const EMPTY_SKIPS = 2;
/** Lobby seats whose socket dropped stay this long (and survive the game start) for a resume. */
const SEAT_GRACE_MS = 60_000;
/** A /join that never opened a WebSocket holds its seat only this long. */
const PENDING_SEAT_MS = 15_000;
/** Seats in a room, one of which is always kept for the host (owner). */
const MAX_PLAYERS = 12;
/** Close code for a player the host removed; the client must not reconnect. */
export const KICKED_CODE = 4003;
const KICKED_MESSAGE = '主催者によって退出になりました';
/** For someone else on a removed player's network: not "you were removed". */
const NETWORK_BANNED_MESSAGE =
  'この通信環境からはこの対戦に参加できません。主催者に新しい対戦を作ってもらってください';
/** To the host, when the removed player was on the host's own network. */
const HOST_NETWORK_GUEST_MESSAGE =
  '主催者と同じ通信環境の人なので、通信環境では止められません。同じ人がまた入ってくることがあります';
const HOST_NETWORK_ACCOUNT_MESSAGE =
  '主催者と同じ通信環境の人なので、ログイン中のアカウントだけを止めました';
/**
 * Display name: NFKC, no control/format characters (bidi overrides, zero-width, newlines),
 * at most two combining marks in a row (no "zalgo"), single spaces; 1–20 characters.
 */
export function cleanName(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 200) throw new HttpError(400, '名前は1〜20文字です');
  const name = stripInvisible(
    // Decompose first so precomposed letters count their marks, then cap and recompose.
    // Crowns are dropped: the host is marked with one, and a guest must not look like the host.
    raw.normalize('NFKD').replace(CROWNS, ''),
  )
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    // Marks with no letter to sit on (start, or after a space: 「゛」 decomposes to space + mark).
    .replace(/(^|\s)\p{M}+/gu, '$1')
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^\p{M}+/u, '')
    .trim();
  assert(/[^\p{M}\s]/u.test(name), '名前を入力してください');
  // An emoji ZWJ chain is one grapheme however long it gets: keep at most GRAPHEME_MAX code
  // points of each (whole ZWJ parts), and at most NAME_MAX_CODE_POINTS in total.
  const capped = graphemes(name).map(capGrapheme).join('');
  assert(graphemes(capped).length <= 20, '名前は1〜20文字です');
  assert([...capped].length <= NAME_MAX_CODE_POINTS, '名前が長すぎます。短くしてください');
  return capped;
}
/** ♔♕♚♛ and 👑 with a skin tone (a variation selector left behind is stripped later). */
const CROWNS = /[\u2654\u2655\u265A\u265B\u{1F451}][\u{1F3FB}-\u{1F3FF}]?/gu;
const GRAPHEME_MAX = 10;
const NAME_MAX_CODE_POINTS = 60;
function capGrapheme(g: string) {
  if ([...g].length <= GRAPHEME_MAX) return g;
  const kept: string[] = [];
  let size = 0;
  for (const part of g.split('\u200D')) {
    const n = [...part].length + (kept.length ? 1 : 0);
    if (size + n > GRAPHEME_MAX) break;
    kept.push(part);
    size += n;
  }
  // Not a ZWJ chain (or its first part alone is too long): keep the first code points.
  return kept.length ? kept.join('\u200D') : [...g].slice(0, GRAPHEME_MAX).join('');
}
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const EMOJI_EXTRA = /[\uFE0F\u{1F3FB}-\u{1F3FF}]/u;
const TAG = /[\u{E0020}-\u{E007F}]/u;
/** Invisible or blank-looking characters: controls, format, default-ignorables and fillers. */
const INVISIBLE = /[\p{C}\p{Default_Ignorable_Code_Point}\u115F\u1160\u3164\uFFA0\u2800]/u;
/** Characters a VS16 (emoji presentation) may follow: pictographs and keycap bases. */
const EMOJI_BASE = /[\p{Extended_Pictographic}#*0-9\u{1F1E6}-\u{1F1FF}]/u;
/**
 * Drop control/format/default-ignorable characters and blank fillers (bidi overrides,
 * zero-width, newlines, Hangul and braille blanks), except the ones emoji need: VS16 after a
 * pictograph or keycap base, a ZWJ between two pictographs (👨‍👩‍👧, ❤️‍🔥) and tag characters
 * after 🏴 (subdivision flags).
 */
function stripInvisible(text: string) {
  const chars = [...text],
    out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (!INVISIBLE.test(c)) {
      out.push(c);
      continue;
    }
    if (c === '\uFE0F') {
      if (out.length && EMOJI_BASE.test(out[out.length - 1])) out.push(c);
      continue;
    }
    if (c === '\u200D') {
      // The last kept character before any VS16/skin tone must be a pictograph, and so the next.
      let j = out.length - 1;
      while (j >= 0 && EMOJI_EXTRA.test(out[j])) j--;
      if (j >= 0 && PICTOGRAPH.test(out[j]) && PICTOGRAPH.test(chars[i + 1] ?? '')) out.push(c);
      continue;
    }
    if (TAG.test(c)) {
      const prev = out[out.length - 1];
      if (prev === '\u{1F3F4}' || (prev && TAG.test(prev) && prev !== '\u{E007F}')) out.push(c);
    }
  }
  return out.join('');
}
/** User-perceived characters (an emoji sequence counts once). */
function graphemes(text: string): string[] {
  if (typeof Intl.Segmenter === 'function')
    return [...new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(text)].map(
      (x) => x.segment,
    );
  return [...text];
}
/** Same name as someone else in the room: add " (2)", " (3)"… and keep it within 20 characters. */
function uniqueName(name: string, taken: string[]) {
  if (!taken.includes(name)) return name;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    // Cut whole graphemes so an emoji sequence is never split.
    const candidate =
      graphemes(name)
        .slice(0, 20 - suffix.length)
        .join('')
        .trimEnd() + suffix;
    if (!taken.includes(candidate)) return candidate;
  }
}
/** Keep the last few address hashes a player used (a phone changes networks). */
function remember(p: Player, client: unknown) {
  if (typeof client !== 'string' || !/^[a-f0-9]{64}$/.test(client)) return;
  p.clients = [...(p.clients ?? []).filter((c) => c !== client), client].slice(-4);
}
function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('');
}
async function sha256(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
const locked = (r: Room, p: Player) =>
  r.phase === 'play' && !!r.current && p.lockedRound === r.round;
export class KarutaRoom extends DurableObject<Env> {
  private room?: Room;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Heartbeats are answered without waking the object (it can stay hibernated).
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
    );
  }
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => {});
    return result;
  }
  private async load() {
    if (!this.room) this.room = await this.ctx.storage.get<Room>('room');
    return this.room;
  }
  private async save() {
    await this.ctx.storage.put('room', this.room!);
  }
  private sockets() {
    return this.ctx.getWebSockets();
  }
  private view(r: Room) {
    return {
      phase: r.phase,
      rules: r.rules,
      players: r.players.map((p) => ({
        id: p.id,
        name: p.name,
        score: p.score,
        host: p.host,
        connected: p.connected,
        lockedOut: locked(r, p),
      })),
      board: r.cards.map((c) => ({ id: c.id, kana: c.kana, image: c.image })),
      taken: r.taken,
      round: r.round,
      deadline: r.deadline,
      gameEnd: r.gameEnd,
      expires: r.expires,
      /** When the room closes (ms epoch): the invite TTL in the lobby, extended on start. */
      expiresAt: r.expires,
      /** Everyone left mid-game: no card is read until someone comes back. */
      paused: !!r.paused,
      serverNow: Date.now(),
      nextAt: r.nextAt,
      prompt: r.current
        ? ((c) => ({ text: c.text, audio: c.audio, audioText: c.audioText, credit: c.credit }))(
            r.cards.find((c) => c.id === r.current)!,
          )
        : null,
      reason: r.reason,
      /** Ended by the host before any card was read (reason 'cancelled'): no ranking. */
      cancelled: r.reason === 'cancelled',
      /** No card was ever read (ended in the lobby or memorize phase): no ranking. */
      notStarted: r.round === 0,
      lastTake: r.lastTake ?? null,
      lastSkip: r.lastSkip ?? null,
      cardTimeoutAt: r.phase === 'play' && r.current && r.readAt ? r.readAt + CARD_TIMEOUT_MS : 0,
    };
  }
  private send(ws: WebSocket, v: unknown) {
    try {
      ws.send(JSON.stringify(v));
    } catch {}
  }
  private broadcast() {
    const r = this.room!;
    const view = this.view(r);
    for (const ws of this.sockets()) {
      const p = r.players.find((x) => x.id === ws.deserializeAttachment()?.playerId);
      this.send(ws, { type: 'state', ...view, lockedOut: !!p && locked(r, p) });
    }
  }
  private async schedule() {
    const r = this.room!;
    const times = [r.expires];
    if (r.phase === 'memorize') times.push(r.deadline);
    if (r.phase === 'play') {
      if (r.gameEnd) times.push(r.gameEnd);
      if (r.nextAt) times.push(r.nextAt);
      if (r.current && r.readAt) times.push(r.readAt + CARD_TIMEOUT_MS);
    }
    // Wake up regularly to notice clients that vanished without a close (see sweep()).
    if ((r.phase === 'memorize' || r.phase === 'play') && r.players.some((p) => p.connected))
      times.push(Date.now() + SWEEP_MS);
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, Math.min(...times)));
  }
  private choose() {
    const r = this.room!;
    let available = r.cards.filter((c) => !r.taken.includes(c.id));
    // A card that just went untaken is not read again immediately (unless it is the last one).
    if (available.length > 1 && r.lastSkip?.round === r.round)
      available = available.filter((c) => c.id !== r.lastSkip!.card);
    if (available.length) {
      r.current = available[crypto.getRandomValues(new Uint32Array(1))[0] % available.length].id;
      r.round++;
      r.readAt = Date.now();
      this.extend(r.readAt);
    }
    r.nextAt = 0;
  }
  /** The game made progress: keep the room alive PLAY_EXTEND_MS more (see MAX_LIVE_PLAY_MS). */
  private extend(now = Date.now()) {
    const r = this.room!;
    if (r.phase !== 'play') return;
    r.expires = Math.max(r.expires, Math.min(now + PLAY_EXTEND_MS, r.deadline + MAX_LIVE_PLAY_MS));
  }
  /** Put the current card back on the board (untaken) and read the next one shortly. */
  private skip(reason: 'allLocked' | 'timeout', now = Date.now()) {
    const r = this.room!;
    if (r.phase !== 'play' || !r.current) return;
    r.lastSkip = { card: r.current, round: r.round, reason, at: now };
    r.current = undefined;
    r.readAt = undefined;
    // Nobody is here to hear the cards: stop reading after EMPTY_SKIPS in a row, until a
    // player reconnects (/ws), instead of cycling the deck in an empty room.
    r.emptySkips = r.players.some((x) => x.connected) ? 0 : (r.emptySkips ?? 0) + 1;
    r.paused = r.emptySkips >= EMPTY_SKIPS;
    r.nextAt = r.paused ? 0 : now + NEXT_CARD_MS;
  }
  /** Last sign of life from a socket's client: a message, an auto-answered ping, or the accept. */
  private lastSeen(ws: WebSocket) {
    const a = ws.deserializeAttachment() as Attachment | null;
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    return Math.max(a?.seen ?? 0, pinged);
  }
  /**
   * Sockets whose client went silent for IDLE_MS (phone lost signal, no close frame) are closed
   * and their players marked disconnected, so the others see 切断 and an all-locked card moves on.
   */
  private sweep(now = Date.now(), lobby = false) {
    const r = this.room!;
    // Not in the lobby on a timer (hidden tabs ping rarely and nothing waits there); /join asks
    // for it so a dead socket cannot hold a seat or the host role.
    if (r.phase !== 'memorize' && r.phase !== 'play' && !(lobby && r.phase === 'lobby'))
      return false;
    let changed = false;
    for (const ws of this.sockets()) {
      if (now - this.lastSeen(ws) <= IDLE_MS) continue;
      const a = ws.deserializeAttachment() as Attachment | null;
      try {
        ws.close(4001, '応答がありません');
      } catch {}
      const p = r.players.find((x) => x.id === a?.playerId);
      if (p && p.connected && p.conn === a?.conn) {
        p.connected = false;
        if (r.phase === 'lobby' && !p.host) p.joined = now;
        changed = true;
      }
    }
    if (changed) this.skipIfAllLocked(now);
    return changed;
  }
  /**
   * Lobby seats without a live socket: a join that never connected is kept PENDING_SEAT_MS, a
   * dropped seat SEAT_GRACE_MS (for a reload). The host seat always stays.
   */
  private prune(now = Date.now()) {
    const r = this.room!;
    if (r.phase !== 'lobby') return;
    r.players = r.players.filter(
      (p) => p.connected || p.host || now - p.joined < (p.conn ? SEAT_GRACE_MS : PENDING_SEAT_MS),
    );
  }
  /** Every connected player has missed this card: nobody can take it, so move on. */
  private skipIfAllLocked(now = Date.now()) {
    const r = this.room!;
    const connected = r.players.filter((x) => x.connected);
    if (connected.length && connected.every((x) => locked(r, x))) this.skip('allLocked', now);
  }
  private async finish(reason: string) {
    const r = this.room!;
    // The host ended it before any card was read: no ranking, just "cancelled".
    if (reason === 'host' && r.round === 0) reason = 'cancelled';
    r.phase = 'ended';
    r.reason = reason;
    r.current = undefined;
    r.nextAt = 0;
    await this.save();
    this.broadcast();
    for (const ws of this.sockets()) {
      try {
        ws.close(1000, '対戦終了');
      } catch {}
    }
    // Everything is deleted now except a results snapshot (names, scores, taken card ids) for
    // players who were offline at the end; an alarm deletes it after FINAL_TTL_MS.
    const now = Date.now();
    const final: StoredFinal = {
      phase: 'ended',
      reason,
      cancelled: reason === 'cancelled',
      notStarted: r.round === 0,
      rules: r.rules,
      players: r.players.map(({ id, name, score, host }) => ({ id, name, score, host })),
      taken: r.taken,
      round: r.round,
      endedAt: now,
      expiresAt: now + FINAL_TTL_MS,
      tokens: Object.fromEntries(r.players.filter((p) => p.resume).map((p) => [p.id, p.resume!])),
    };
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put('final', final);
    await this.ctx.storage.setAlarm(final.expiresAt);
  }
  /**
   * 410 for a finished (or never created) room. The results snapshot (names and scores) is only
   * returned to a player of that game: /resume with a valid token, while the snapshot lasts.
   */
  private async gone(req?: Request) {
    const stored = await this.ctx.storage.get<StoredFinal>('final');
    const error = 'この対戦は終了または期限切れです';
    if (!stored) return json({ error }, 410, 'no-cache');
    const { tokens, ...final } = stored;
    let player = false;
    if (req) {
      const b = await body(req, 4096).catch(() => null);
      const hash = b && tokens[b.playerId];
      player =
        !!hash &&
        typeof b.resume === 'string' &&
        b.resume.length === 64 &&
        hash === (await sha256(b.resume));
    }
    return json({ error, phase: 'ended', ...(player ? { final } : {}) }, 410, 'no-cache');
  }
  private async advance() {
    const r = await this.load();
    if (!r) return;
    if (r.phase === 'ended') return;
    const now = Date.now();
    if (this.sweep(now)) {
      await this.save();
      await this.schedule();
      this.broadcast();
    }
    if (now >= r.expires) {
      await this.finish('expired');
      return;
    }
    if (r.phase === 'memorize' && now >= r.deadline) {
      r.phase = 'play';
      r.gameEnd = r.rules.mode === 'time' ? r.deadline + r.rules.durationSeconds * 1000 : 0;
      this.choose();
    }
    if (r.phase === 'play' && r.gameEnd && now >= r.gameEnd) {
      await this.finish('time');
      return;
    }
    if (r.phase === 'play' && r.current && r.readAt && now >= r.readAt + CARD_TIMEOUT_MS)
      this.skip('timeout', now);
    if (r.phase === 'play' && r.nextAt && now >= r.nextAt) this.choose();
  }
  async fetch(req: Request) {
    return this.serial(async () => {
      try {
        const path = new URL(req.url).pathname;
        if (path === '/init') {
          assert(!(await this.load()), '作成済みです', 409);
          const b = await body(req, DECK_BODY_MAX, DECK_TOO_LARGE);
          const shuffled = [...b.cards] as Card[];
          for (let i = shuffled.length - 1; i > 0; i--) {
            const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
          }
          this.room = {
            owner: b.owner,
            cards: shuffled,
            rules: b.rules,
            players: [],
            phase: 'lobby',
            created: Date.now(),
            expires: Date.now() + b.ttl * 1000,
            deadline: 0,
            gameEnd: 0,
            taken: [],
            round: 0,
            nextAt: 0,
          };
          await this.save();
          await this.schedule();
          return json({ ok: true });
        }
        await this.advance();
        const r = await this.load();
        if (!r || r.phase === 'ended') return await this.gone(path === '/resume' ? req : undefined);
        if (path === '/status') return json({ phase: r.phase }, 200, 'no-cache');
        if (path === '/join') {
          assert(r.phase === 'lobby', 'この対戦はすでに始まっています', 409);
          const b = await body(req);
          // A removed player cannot come back through the invite URL (same account, or the same
          // address unless it is the host's). The host (owner) is never banned.
          if (b.user !== r.owner) {
            assert(
              !(typeof b.userKey === 'string' && r.bannedUsers?.includes(b.userKey)),
              KICKED_MESSAGE,
              403,
            );
            assert(
              !(typeof b.client === 'string' && r.bannedClients?.includes(b.client)),
              NETWORK_BANNED_MESSAGE,
              403,
            );
            assert(
              !(
                typeof b.client === 'string' &&
                r.restrictedClients?.includes(b.client) &&
                !r.players.some((x) => x.host && x.clients?.includes(b.client as string))
              ),
              NETWORK_BANNED_MESSAGE,
              403,
            );
          }
          const name = cleanName(b.name);
          const now = Date.now();
          // Dead sockets (no frame for IDLE_MS) give up their seat, and the host role.
          this.sweep(now, true);
          this.prune(now);
          const host = b.user === r.owner;
          let p = host ? r.players.find((x) => x.host) : undefined;
          if (!p) {
            // One seat stays free for the host until the host has joined.
            const limit = host || r.players.some((x) => x.host) ? MAX_PLAYERS : MAX_PLAYERS - 1;
            assert(r.players.length < limit, '参加者は12人までです', 409);
            p = {
              id: crypto.randomUUID(),
              name: uniqueName(
                name,
                r.players.map((x) => x.name),
              ),
              score: 0,
              host,
              ticket: crypto.randomUUID(),
              joined: Date.now(),
              connected: false,
            };
            r.players.push(p);
          } else {
            assert(!p.connected, '主催者は既に接続しています', 409);
            p.ticket = crypto.randomUUID();
            p.name = uniqueName(
              name,
              r.players.filter((x) => x !== p).map((x) => x.name),
            );
          }
          remember(p, b.client);
          if (typeof b.userKey === 'string') p.user = b.userKey;
          const resume = randomToken();
          p.resume = await sha256(resume);
          await this.save();
          this.broadcast();
          return json({ ticket: p.ticket, playerId: p.id, resume });
        }
        if (path === '/resume') {
          // Re-attach as the same player in any phase (reload or network drop): keeps id, score, host.
          const b = await body(req);
          assert(!r.kicked?.includes(b.playerId), KICKED_MESSAGE, 403);
          const p = r.players.find((x) => x.id === b.playerId);
          // The seat is gone (dropped before the start): joining is closed, so say so plainly.
          assert(p || r.phase === 'lobby', 'この対戦はすでに始まっています', 409);
          assert(
            p?.resume &&
              typeof b.resume === 'string' &&
              b.resume.length === 64 &&
              p.resume === (await sha256(b.resume)),
            '再接続できません。もう一度参加してください',
            403,
          );
          p.ticket = crypto.randomUUID();
          remember(p, b.client);
          await this.save();
          return json({ ticket: p.ticket, playerId: p.id });
        }
        if (path === '/ws') {
          assert(
            req.headers.get('Upgrade')?.toLowerCase() === 'websocket',
            'WebSocketが必要です',
            426,
          );
          const ticket = new URL(req.url).searchParams.get('ticket');
          const p = r.players.find((x) => x.ticket === ticket);
          assert(ticket && p, '参加情報が無効です', 403);
          // Tickets come from /join (lobby only) or /resume; a newer socket replaces an older one.
          for (const old of this.sockets())
            if (old.deserializeAttachment()?.playerId === p.id)
              try {
                old.close(4000, '別の画面で再接続しました');
              } catch {}
          p.connected = true;
          p.ticket = '';
          p.conn = crypto.randomUUID();
          if (r.paused) {
            // Someone is back: carry on reading.
            r.paused = false;
            r.emptySkips = 0;
            if (r.phase === 'play' && !r.current) r.nextAt = Date.now() + NEXT_CARD_MS;
            this.extend();
          }
          const pair = new WebSocketPair();
          this.ctx.acceptWebSocket(pair[1]);
          pair[1].serializeAttachment({
            playerId: p.id,
            conn: p.conn,
            lastTap: 0,
            seen: Date.now(),
          } satisfies Attachment);
          await this.save();
          await this.schedule();
          this.broadcast();
          return new Response(null, { status: 101, webSocket: pair[0] });
        }
        return json({ error: 'Not found' }, 404);
      } catch (e) {
        if (e instanceof HttpError) return json({ error: e.message }, e.status);
        console.error(e);
        return json({ error: '対戦サーバーでエラーが発生しました' }, 500);
      }
    });
  }
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    await this.serial(async () => {
      try {
        // Any frame is a sign of life (checked by sweep() in advance()).
        const seen = ws.deserializeAttachment() as Attachment | null;
        if (seen) ws.serializeAttachment({ ...seen, seen: Date.now() });
        await this.advance();
        const r = await this.load();
        if (!r || r.phase === 'ended') return;
        assert(typeof message === 'string' && message.length < 1024, 'メッセージが不正です');
        let b: any;
        try {
          b = JSON.parse(message);
        } catch {
          throw new HttpError(400, 'JSONが不正です');
        }
        const attachment = ws.deserializeAttachment();
        const p = r.players.find((x) => x.id === attachment?.playerId);
        assert(p, '参加情報がありません', 403);
        if (b.type === 'start') {
          assert(p.host && r.phase === 'lobby', '開始できません', 403);
          assert(
            r.players.some((x) => x.host && x.connected),
            '主催者が未接続です',
          );
          // Keep seats that dropped only moments ago: they can still resume (shown as 切断).
          const now = Date.now();
          r.players = r.players.filter(
            // Only seats that had a socket at some point; joins that never connected are dropped.
            (x) =>
              x.connected || x.host || (!!x.conn && !!x.resume && now - x.joined < SEAT_GRACE_MS),
          );
          r.phase = 'memorize';
          r.deadline = now + r.rules.memorizeSeconds * 1000;
          const play =
            r.rules.mode === 'time'
              ? r.rules.durationSeconds * 1000
              : Math.min(
                  MAX_PLAY_MS,
                  Math.max(MIN_PLAY_MS, r.cards.length * (CARD_TIMEOUT_MS + NEXT_CARD_MS)),
                );
          r.expires = Math.max(r.expires, r.deadline + play + EXPIRY_MARGIN_MS);
          r.lastTake = undefined;
          await this.advance();
        } else if (b.type === 'kick') {
          // The host removes a player: seat (and score) gone, socket closed, token revoked.
          assert(p.host, '主催者のみ退出させられます', 403);
          const target = r.players.find((x) => x.id === b.playerId);
          assert(target && !target.host, 'この参加者は退出させられません', 400);
          // Only seats that are connected now and joined before the target shield its address:
          // never the target's own later seats or bare joins that never opened a socket.
          const earlier = r.players.slice(0, r.players.indexOf(target));
          r.players = r.players.filter((x) => x !== target);
          r.kicked = [...(r.kicked ?? []), target.id];
          // Ban for this room only: always the account (if signed in).
          if (target.user) r.bannedUsers = [...new Set([...(r.bannedUsers ?? []), target.user])];
          const hostClients = new Set(r.players.find((x) => x.host)?.clients ?? []);
          const shield = new Set(
            earlier.filter((x) => !x.host && x.connected).flatMap((x) => x.clients ?? []),
          );
          let hostNetwork = false;
          const banned = new Set(r.bannedClients ?? []);
          const restricted = new Set(r.restrictedClients ?? []);
          for (const c of target.clients ?? []) {
            if (hostClients.has(c)) {
              // The host's own network is never blocked; only the account (if any) is.
              hostNetwork = true;
            } else if (shield.has(c)) {
              // Shared with an earlier, connected player: stop new seats from it, keep theirs.
              // A second removal from the same address bans it.
              const kicks = (r.sharedKicks ??= {});
              kicks[c] = (kicks[c] ?? 0) + 1;
              restricted.add(c);
              if (kicks[c] >= 2) banned.add(c);
            } else banned.add(c);
          }
          r.bannedClients = [...banned];
          r.restrictedClients = [...restricted];
          if (hostNetwork)
            this.send(ws, {
              type: 'notice',
              message: target.user ? HOST_NETWORK_ACCOUNT_MESSAGE : HOST_NETWORK_GUEST_MESSAGE,
            });
          for (const other of this.sockets())
            if (other.deserializeAttachment()?.playerId === target.id) {
              this.send(other, { type: 'kicked', message: KICKED_MESSAGE });
              try {
                other.close(KICKED_CODE, KICKED_MESSAGE);
              } catch {}
            }
          this.skipIfAllLocked();
        } else if (b.type === 'end') {
          assert(p.host, '主催者のみ終了できます', 403);
          await this.finish('host');
          return;
        } else if (b.type === 'tap') {
          assert(
            r.phase === 'play' && r.current && b.round === r.round,
            '次の読み札を待ってください',
            409,
          );
          const now = Date.now();
          assert(now - (attachment.lastTap || 0) >= 200, '少し待ってタップしてください', 429);
          attachment.lastTap = now;
          ws.serializeAttachment(attachment);
          if (locked(r, p)) {
            this.send(ws, {
              type: 'error',
              message: 'お手つき中です。次の読み札まで待ってください',
              lockedOut: true,
            });
            return;
          }
          if (b.card !== r.current) {
            p.lockedRound = r.round;
            this.send(ws, {
              type: 'miss',
              message: 'お手つき。次の読み札まで札はとれません',
              lockedOut: true,
              round: r.round,
            });
            // Everyone connected missed: the card stays on the board and the next one is read.
            this.skipIfAllLocked(now);
            await this.save();
            await this.schedule();
            this.broadcast();
            return;
          }
          r.taken.push(r.current);
          p.score++;
          r.lastTake = { card: r.current, player: p.id, round: r.round, at: now };
          r.current = undefined;
          r.readAt = undefined;
          r.nextAt = now + NEXT_CARD_MS;
          this.extend(now);
          if (r.taken.length === r.cards.length) {
            await this.finish('all');
            return;
          }
          if (r.rules.mode === 'target' && p.score >= r.rules.target) {
            await this.finish('target');
            return;
          }
        } else {
          assert(b.type === 'ping', '操作が不正です');
          this.send(ws, { type: 'pong' });
          return;
        }
        await this.save();
        await this.schedule();
        this.broadcast();
      } catch (e) {
        this.send(ws, {
          type: 'error',
          message: e instanceof HttpError ? e.message : '操作に失敗しました',
        });
      }
    });
  }
  async webSocketClose(ws: WebSocket) {
    await this.serial(async () => {
      const r = await this.load();
      if (!r || r.phase === 'ended') return;
      const a = ws.deserializeAttachment();
      const p = r.players.find((x) => x.id === a?.playerId);
      // Ignore the close of a socket that a resumed connection already replaced.
      if (p && (!p.conn || p.conn === a?.conn)) {
        p.connected = false;
        // Lobby seats stay for SEAT_GRACE_MS so a reload can resume (also across the game start);
        // /join prunes them after that. Active scores always stay.
        if (r.phase === 'lobby' && !p.host) p.joined = Date.now();
        // The players still connected may all have missed this card already.
        this.skipIfAllLocked();
        await this.save();
        await this.schedule();
        this.broadcast();
      }
    });
  }
  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }
  async alarm() {
    await this.serial(async () => {
      await this.advance();
      if (this.room && this.room.phase !== 'ended') {
        await this.save();
        await this.schedule();
        this.broadcast();
        return;
      }
      const final = await this.ctx.storage.get<Final>('final');
      if (final && Date.now() >= final.expiresAt - 1000) {
        this.room = undefined;
        await this.ctx.storage.deleteAll();
        await this.ctx.storage.deleteAlarm();
      }
    });
  }
}
