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

/**
 * 再生中、画面を開いている人がいるときのポーリング間隔(いなければ3倍)。
 * 次の1曲は常にSpotifyのキューに載せてあるので、確認が遅れても曲は途切れない。
 * Spotifyのアクセス回数の上限を使い切らないよう控えめにし、曲の終わりの直後だけ必ず確かめる
 */
const DEFAULT_POLL_MS = 10000;
/** 再生していない(一時停止・端末なし)ときのポーリング間隔 */
const IDLE_POLL_MS = 30000;
/** 最後のアクセスからこの時間は「画面を開いている人がいる」とみなす(ライブ配信が使えない端末のため) */
const WATCH_GRACE_MS = 60 * 1000;
/**
 * 誰も画面を開いておらず、リクエストも無い状態がこれだけ続いたら、再生中でもポーリングを止める(次のアクセスで再開)。
 * ホストが一人で音楽を聴いているだけの間に、Spotifyのアクセス回数の上限を使ってしまわないように
 */
const QUIET_STOP_MS = 20 * 60 * 1000;
/** 再生もアクセスもない状態がこれだけ続いたらポーリングを止める(次のアクセスで再開) */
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
    // 通しテストで時間を短くするための設定(普段は既定値)
    this.quietStopMs = Number(env.QUIET_STOP_MS) || QUIET_STOP_MS;
    this.watchGraceMs = Number(env.WATCH_GRACE_MS) || WATCH_GRACE_MS;
    this.sse = new Set();
    this.lastRequestAt = 0;
    /**
     * この入れ物が起動した時刻。Cloudflareは、しばらくアクセスが無いと入れ物をメモリから外し、
     * 次のアラームで作り直す(更新の反映でも作り直す)。そのとき「最後のアクセス」の記録は消えるので、
     * 起動した時刻からも数えて、作り直された直後にポーリングを止めてしまわないようにする
     * (止めると、画面を誰も開いていない間にプレイリストの曲が「次に再生」へ入らなくなる)
     */
    this.bootAt = Date.now();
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
    // Spotifyに止められている間は呼ばずに、解けるまで眠る(途中で呼ぶと制限が延びることがある)
    const blocked = this.room.rateLimitRemainingMs();
    if (blocked > 0) {
      await this.scheduleAlarm(blocked + 2000);
      return;
    }
    const now = Date.now();
    const lastUse = Math.max(this.lastRequestAt, this.bootAt);
    const lastActivity = Math.max(this.room.lastPlayingAt, lastUse);
    if (!this.room.isPlaying && now - lastActivity > DEEP_IDLE_MS) {
      console.log('[alarm] 長時間再生がないためポーリングを停止(次のアクセスで再開)');
      return;
    }
    const watched = this.sse.size > 0 || now - this.lastRequestAt < this.watchGraceMs;
    if (!watched && !this.room.hasWork && now - lastUse > this.quietStopMs) {
      console.log('[alarm] しばらく誰も使っていないためポーリングを停止(次のアクセスで再開)');
      return;
    }
    if (!this.room.isPlaying) return this.scheduleAlarm(IDLE_POLL_MS);
    await this.scheduleAlarm(this.room.nextPollDelay(this.pollMs, watched));
  }

  /**
   * 指定時間後にポーリングする(既にもっと早い予定があればそちらを優先)。
   * 同時に呼ばれると「確認→設定」が入り混じって遅い方の予定が勝つことがあるので、1つずつ順番に処理する
   * (ローカルファイルの曲へ切り替える時刻の予定が上書きされて、切り替えが遅れるのを防ぐ)
   */
  scheduleAlarm(ms) {
    const at = Date.now() + ms;
    this.alarmChain = (this.alarmChain || Promise.resolve())
      .then(async () => {
        const current = await this.ctx.storage.getAlarm();
        if (current === null || current > at) await this.ctx.storage.setAlarm(at);
      })
      .catch((e) => console.error('[alarm] 予定の設定に失敗:', e && e.message));
    return this.alarmChain;
  }

  /** ホストがログイン済みなのにポーリングが止まっていたら再開する */
  async ensureAlarm() {
    if (!this.room.tokens) return;
    await (this.alarmChain || Promise.resolve());
    const current = await this.ctx.storage.getAlarm();
    if (current === null) await this.scheduleAlarm(300);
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
