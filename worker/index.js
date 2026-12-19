/**
 * クラウド版(Cloudflare Workers 無料プラン)。PCを起動しておく必要がない。
 *
 * 構成:
 *   - 画面(public/)は Cloudflare の静的ファイル配信がそのまま返す
 *   - /api/*, /login, /callback はこのWorkerが受け、部屋の状態を持つ
 *     Durable Object(JamRoomDO、1つだけ)へ転送する
 *   - 再生状態のポーリングは Durable Object の「アラーム」で回す。
 *     画面を開いている人がいなくても、ホストのSpotifyが再生中なら動き続ける
 *
 * 交通整理のロジック自体は core/room.js(PC版と共通)。
 */

import core from '../core/room.js';

const { JamRoom } = core;

/** 再生中のポーリング間隔 */
const DEFAULT_POLL_MS = 3000;
/** 再生していない(一時停止・端末なし)ときのポーリング間隔 */
const IDLE_POLL_MS = 20000;
/** 再生も画面アクセスもない状態がこれだけ続いたらポーリングを止める(次のアクセスで再開) */
const DEEP_IDLE_MS = 2 * 60 * 60 * 1000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/login' || url.pathname === '/callback') {
      const stub = env.ROOM.get(env.ROOM.idFromName('main'));
      return stub.fetch(request);
    }
    // ホスト画面(同じ画面のホスト用の表示)
    if (url.pathname === '/host' || url.pathname === '/host/') {
      return Response.redirect(new URL('/#host', url).toString(), 302);
    }
    // 静的ファイルに無いパスはトップページへ
    return Response.redirect(new URL('/', url).toString(), 302);
  },
};

export class JamRoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.pollMs = Number(env.POLL_INTERVAL_MS) || DEFAULT_POLL_MS;
    this.sse = new Set();
    this.lastRequestAt = Date.now();
    this.encoder = new TextEncoder();

    this.room = new JamRoom({
      clientId: env.SPOTIFY_CLIENT_ID,
      clientSecret: env.SPOTIFY_CLIENT_SECRET,
      accessCode: env.ACCESS_CODE,
      hostCode: env.HOST_CODE,
      // テスト時に偽のSpotifyへ向けるための設定(通常は未設定)
      accountsBase: env.SPOTIFY_ACCOUNTS_BASE,
      apiBase: env.SPOTIFY_API_BASE,
      // 無料プランは1回の処理で外部へのリクエストが50回までなので、読み込む曲数を抑える
      maxPlaylistTracks: 300,
      onChange: () => this.broadcast(),
      schedulePoll: (ms) => {
        this.ctx.waitUntil(this.scheduleAlarm(ms));
      },
    });

    // 保存しておいた状態を、最初のリクエストを処理する前に読み込む
    ctx.blockConcurrencyWhile(async () => {
      const snap = await ctx.storage.get('snapshot');
      if (snap) this.room.restore(snap);
      this.room.dirty = false;
    });
  }

  // -------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------

  async fetch(request) {
    const url = new URL(request.url);
    const code = request.headers.get('x-access-code') || url.searchParams.get('code') || '';
    const hostCode = request.headers.get('x-host-code') || url.searchParams.get('hostCode') || '';
    this.lastRequestAt = Date.now();

    if (url.pathname === '/api/events') {
      if (!this.room.checkAccess(code, hostCode)) {
        return Response.json({ error: '合言葉が違います', needCode: true }, { status: 401 });
      }
      await this.ensureAlarm();
      return this.openEventStream(url.searchParams.get('clientId'));
    }
    // 参加者一覧を出す前に、閉じられた画面のライブ配信を見つけて外す(「今開いている人」を正確にする)
    if (url.pathname === '/api/host/members') this.pingAll();

    let body = {};
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      try {
        body = await request.json();
      } catch {
        body = {};
      }
    }

    const r = await this.room.handle({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
      origin: url.origin,
      code,
      hostCode,
    });
    await this.saveIfDirty();
    await this.ensureAlarm();

    if (r.redirect) {
      return new Response(null, { status: r.status || 302, headers: { Location: r.redirect } });
    }
    if (r.html !== undefined) {
      return new Response(r.html, { status: r.status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    return Response.json(r.json, { status: r.status, headers: { 'Cache-Control': 'no-store' } });
  }

  // -------------------------------------------------------------------------
  // 再生監視ループ(アラーム)
  // -------------------------------------------------------------------------

  async alarm() {
    try {
      await this.room.pollTick();
    } catch (e) {
      console.error('[alarm] ポーリングに失敗:', e && e.message);
    }
    await this.saveIfDirty();

    if (!this.room.tokens) return; // ホスト未ログインなら止める(ログインで再開)
    const now = Date.now();
    const lastActivity = Math.max(this.room.lastPlayingAt, this.lastRequestAt);
    if (!this.room.isPlaying && now - lastActivity > DEEP_IDLE_MS) {
      console.log('[alarm] 長時間再生がないためポーリングを停止(次のアクセスで再開)');
      return;
    }
    await this.scheduleAlarm(this.room.isPlaying ? this.pollMs : IDLE_POLL_MS);
  }

  /** 指定時間後にポーリングする(既にもっと早い予定があればそちらを優先) */
  async scheduleAlarm(ms) {
    const at = Date.now() + ms;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /** ホストがログイン済みなのにポーリングが止まっていたら再開する */
  async ensureAlarm() {
    if (!this.room.tokens) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null) await this.ctx.storage.setAlarm(Date.now() + 300);
  }

  async saveIfDirty() {
    if (!this.room.dirty) return;
    this.room.dirty = false;
    await this.ctx.storage.put('snapshot', this.room.snapshot());
  }

  // -------------------------------------------------------------------------
  // SSE(状態のライブ配信)
  // -------------------------------------------------------------------------

  openEventStream(cid) {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const client = { writer, cid: cid ? String(cid).slice(0, 100) : null };
    this.sse.add(client);
    this.room.streamOpened(client.cid);
    // 画面が閉じられると配信が打ち切られる
    writer.closed.catch(() => this.drop(client));
    this.send(client, this.frame());
    return new Response(readable, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  frame() {
    return this.encoder.encode(`data: ${JSON.stringify(this.room.stateJson())}\n\n`);
  }

  send(client, bytes) {
    client.writer.write(bytes).catch(() => {
      // 画面が閉じられた
      this.drop(client);
    });
  }

  drop(client) {
    if (!this.sse.delete(client)) return; // すでに外してある
    this.room.streamClosed(client.cid);
  }

  pingAll() {
    const bytes = this.encoder.encode(': ping\n\n');
    for (const client of this.sse) this.send(client, bytes);
  }

  broadcast() {
    if (!this.sse.size) return;
    const bytes = this.frame();
    for (const client of this.sse) this.send(client, bytes);
  }
}
