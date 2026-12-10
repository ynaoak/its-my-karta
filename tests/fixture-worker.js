import app, { KarutaRoom as Base } from '../src/worker.ts';
export default app;
export class KarutaRoom extends Base {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/__inspect')
      return Response.json({
        entries: [...(await this.ctx.storage.list())].map(([key]) => key),
        alarm: await this.ctx.storage.getAlarm(),
      });
    if (path === '/__expiry') {
      const r = await this.ctx.storage.get('room');
      r.expires = Date.now() + 80;
      this.room = r;
      await this.ctx.storage.put('room', r);
      await this.ctx.storage.setAlarm(r.expires);
      return Response.json({ ok: true });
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
      // Pretend a player's client went silent IDLE_MS (+1 s) ago, then let the alarm sweep.
      const player = new URL(req.url).searchParams.get('player');
      for (const ws of this.ctx.getWebSockets()) {
        const a = ws.deserializeAttachment();
        if (a?.playerId === player) ws.serializeAttachment({ ...a, seen: Date.now() - 41_000 });
      }
      await this.ctx.storage.setAlarm(Date.now() + 80);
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
