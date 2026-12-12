import app, { KarutaRoom as Base } from '../src/worker.ts';
import { IDLE_MS, MAX_LIVE_PLAY_MS } from '../src/room.ts';
// Test-only: counts MEDIA (R2) calls and can make the next get() return null or throw.
const mediaStats = { head: 0, get: 0 };
let mediaNext = null;
function countedMedia(bucket) {
  return new Proxy(bucket, {
    get(target, prop) {
      if (prop === 'head')
        return (...a) => {
          mediaStats.head++;
          return target.head(...a);
        };
      if (prop === 'get')
        return async (...a) => {
          mediaStats.get++;
          const mode = mediaNext;
          mediaNext = null;
          if (mode === 'null') return null;
          if (mode === 'throw') throw new Error('fixture: get failed');
          return target.get(...a);
        };
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
export default {
  fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/__media') {
      const next = url.searchParams.get('next');
      if (url.searchParams.has('reset')) {
        mediaStats.head = 0;
        mediaStats.get = 0;
      }
      if (next) mediaNext = next === 'none' ? null : next;
      return Response.json({ ...mediaStats, next: mediaNext });
    }
    return app.fetch(req, { ...env, MEDIA: countedMedia(env.MEDIA) }, ctx);
  },
  scheduled: app.scheduled?.bind(app),
};
export class KarutaRoom extends Base {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/__inspect')
      return Response.json({
        entries: [...(await this.ctx.storage.list())].map(([key]) => key),
        alarm: await this.ctx.storage.getAlarm(),
      });
    if (path === '/__bans') {
      // How many addresses are banned / restricted (the hashes themselves are opaque).
      const r = this.room ?? (await this.ctx.storage.get('room'));
      return Response.json({
        banned: r.bannedClients?.length ?? 0,
        restricted: r.restrictedClients?.length ?? 0,
      });
    }
    if (path === '/__peek') {
      const r = this.room ?? (await this.ctx.storage.get('room'));
      return Response.json({
        phase: r.phase,
        paused: !!r.paused,
        round: r.round,
        reading: !!r.current,
        expires: r.expires,
      });
    }
    if (path === '/__expiry') {
      // The room expires in ?in ms (default 80).
      const r = await this.ctx.storage.get('room');
      r.expires = Date.now() + Number(new URL(req.url).searchParams.get('in') ?? 80);
      this.room = r;
      await this.ctx.storage.put('room', r);
      await this.ctx.storage.setAlarm(r.expires);
      return Response.json({ ok: true });
    }
    if (path === '/__deadline') {
      // The memorize time ended ?ago ms ago (moves the MAX_LIVE_PLAY_MS cap on sliding expiry).
      const r = await this.ctx.storage.get('room');
      r.deadline = Date.now() - Number(new URL(req.url).searchParams.get('ago'));
      this.room = r;
      await this.ctx.storage.put('room', r);
      return Response.json({ deadline: r.deadline, cap: r.deadline + MAX_LIVE_PLAY_MS });
    }
    if (path === '/__time') {
      const r = await this.ctx.storage.get('room');
      r.gameEnd = Date.now() + 80;
      this.room = r;
      await this.ctx.storage.put('room', r);
      await this.ctx.storage.setAlarm(r.gameEnd);
      return Response.json({ ok: true });
    }
    if (path === '/__cardTimeout') {
      // Pretend the current card was read CARD_TIMEOUT_MS ago (minus 80 ms).
      const r = await this.ctx.storage.get('room');
      r.readAt = Date.now() - 30_000 + 80;
      this.room = r;
      await this.ctx.storage.put('room', r);
      await this.ctx.storage.setAlarm(Date.now() + 80);
      return Response.json({ ok: true });
    }
    if (path === '/__idle') {
      // Pretend these players sent no message for IDLE_MS (+1 s), then let the alarm sweep.
      // Auto-answered pings are not faked: getWebSocketAutoResponseTimestamp stays real.
      const players = new URL(req.url).searchParams.getAll('player');
      for (const ws of this.ctx.getWebSockets()) {
        const a = ws.deserializeAttachment();
        if (players.includes(a?.playerId))
          ws.serializeAttachment({ ...a, seen: Date.now() - IDLE_MS - 1000 });
      }
      await this.ctx.storage.setAlarm(Date.now() + 80);
      return Response.json({ ok: true });
    }
    if (path === '/__age') {
      // Make every seat look older by ?ms (for the never-connected / dropped seat windows).
      const ms = Number(new URL(req.url).searchParams.get('ms'));
      const r = await this.ctx.storage.get('room');
      for (const p of r.players) p.joined -= ms;
      this.room = r;
      await this.ctx.storage.put('room', r);
      return Response.json({ ok: true });
    }
    if (path === '/__finalExpire') {
      const f = await this.ctx.storage.get('final');
      f.expiresAt = Date.now() + 80;
      await this.ctx.storage.put('final', f);
      await this.ctx.storage.setAlarm(f.expiresAt);
      return Response.json({ ok: true });
    }
    return super.fetch(req);
  }
}
