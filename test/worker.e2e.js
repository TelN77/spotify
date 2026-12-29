'use strict';

/**
 * 通しテスト(クラウド版・PC版の両方)。
 *
 * サーバーを実際に起動し、偽のSpotifyサーバーにつないで
 * 「ログイン → リクエスト → 順番通りに再生される → 再起動しても続く」
 * までを動かして確認する。実際のCloudflareやSpotifyには一切つながない。
 *
 *   npm run test:worker   … クラウド版(Cloudflareと同じ実行環境 workerd を wrangler dev で起動)
 *   npm run test:pc       … PC版(node server.js)
 */

const http = require('http');
const { spawn } = require('child_process');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

/** 複数のテストを同時に流すとき用(ポートが重ならないようにずらす) */
const PORT_OFFSET = Number(process.env.TEST_PORT_OFFSET || 0);
const FAKE_PORT = 9719 + PORT_OFFSET;
const WORKER_PORT = 8799 + PORT_OFFSET;
const CODE = 'test-code';
/** ホスト用の合言葉(テスト用の偽物) */
const HOST_CODE = 'test-host-code';
const T0 = Date.now();
const TRACK_MS = 6000; // テストを速く終えるため1曲6秒にする
const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const TARGET = process.argv.includes('--pc') ? 'pc' : 'worker';

// ---------------------------------------------------------------------------
// 偽のSpotify(時間経過で曲が進むプレイヤー)
// ---------------------------------------------------------------------------

const player = {
  current: { uri: 'spotify:track:start', startedAt: Date.now() },
  queue: [],
  repeat: 'off',
  playLog: ['spotify:track:start'],
  dupeQueueEvents: [],
  tokenRequests: 0,
  liked: new Set(),
  contextPlays: [],
  /** 秒数を入れると、Spotify API(/v1/...)へのアクセスに 429 + その Retry-After を返す */
  blockSeconds: 0,
  /** true: キューが空になっても止まらず、本物のように別の曲(おすすめ等)を流し続ける */
  autoContinue: false,
  autoN: 0,
  /** true: 音楽を流している端末が無い(ホストがSpotifyアプリを開いていない) */
  noDevice: false,
  /** true: 今の曲のまま進めない(画面の確認をゆっくりしたいテスト用) */
  hold: false,
  /** 一時停止した時刻(再生中は 0) */
  pausedAt: 0,
  trace: [],
};

function advance() {
  if (player.pausedAt) {
    // 止まっている間は、再生位置もそのまま
    player.current.startedAt += Date.now() - player.pausedAt;
    player.pausedAt = Date.now();
    return;
  }
  if (player.noDevice || player.hold) return; // 流している端末が無い間(と hold 中)は曲も進まない
  // 曲が終わっていたらキューの先頭へ進める(キューが空なら最後の曲で停止)
  while (Date.now() - player.current.startedAt >= TRACK_MS) {
    const endedAt = player.current.startedAt + TRACK_MS;
    const next = player.queue.shift() || (player.autoContinue ? 'spotify:track:AUTO' + ++player.autoN : null);
    if (!next) {
      player.current.stoppedAt = endedAt;
      return;
    }
    player.current = { uri: next, startedAt: endedAt };
    player.playLog.push(next);
  }
}

function playTrack(uri) {
  player.current = { uri, startedAt: Date.now() };
  player.pausedAt = 0;
  player.playLog.push(uri);
}

/** フォールバックのプレイリスト(3曲目はローカルファイル。この偽の端末には入っている) */
const LOCAL = 'spotify:local:Me:Mine:L1';
const PLAYLIST = ['spotify:track:P1', LOCAL, 'spotify:track:P2', 'spotify:track:P3'];
/** 長いプレイリスト(230曲)。途中に削除済みの曲(中身が null)が混ざり、「次のページ」の印は付けない */
const LONG_ID = 'LONGPLAYLIST0000001';
const LONG = Array.from({ length: 230 }, (_, i) => 'spotify:track:L' + i);
const LONG_REMOVED = new Set([120, 121, 122]);
const shortName = (uri) => uri.split(':').pop();

const trackObj = (uri) =>
  uri.startsWith('spotify:local:')
    ? { uri, id: null, is_local: true, name: shortName(uri), duration_ms: TRACK_MS, artists: [{ name: 'Me' }], album: { name: 'Mine', images: [] } }
    : {
        uri,
        id: uri.split(':').pop(),
        name: uri.split(':').pop(),
        duration_ms: TRACK_MS,
        artists: [{ name: 'Artist' }],
        album: { images: [{ url: 'https://img.test/l' }, { url: 'https://img.test/s' }] },
      };

const fake = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(obj === undefined ? '' : JSON.stringify(obj));
    };
    const p = url.pathname;
    player.requestCount = (player.requestCount || 0) + 1;
    advance();
    // 失敗したときの手がかり(いつ・何を呼ばれ、そのとき何が流れていたか)
    player.trace.push(`${((Date.now() - T0) / 1000).toFixed(1)}s ${req.method} ${p} 再生中=${shortName(player.current.uri)}${player.current.stoppedAt ? '(停止)' : ''} キュー=${player.queue.map(shortName)}`);

    if (p === '/api/token') {
      player.tokenRequests++;
      return send(200, {
        access_token: 'AT',
        refresh_token: 'RT',
        expires_in: 3600,
        scope: 'user-library-read user-library-modify playlist-read-private playlist-read-collaborative',
      });
    }
    if (player.blockSeconds && p.startsWith('/v1/')) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(player.blockSeconds) });
      return res.end(JSON.stringify({ error: { status: 429, message: 'API rate limit exceeded' } }));
    }
    if (p === '/v1/me') return send(200, { id: 'host', display_name: 'Host' });
    if (p === '/v1/me/library' && req.method === 'PUT') {
      for (const u of (url.searchParams.get('uris') || '').split(',')) if (u) player.liked.add(u);
      return send(200);
    }
    if (p === '/v1/me/library/contains') {
      return send(200, (url.searchParams.get('uris') || '').split(',').map((u) => player.liked.has(u)));
    }
    if (player.noDevice && p.startsWith('/v1/me/player')) {
      if (p === '/v1/me/player' && req.method === 'GET') return send(204);
      return send(404, { error: { status: 404, message: 'Player command failed: No active device found', reason: 'NO_ACTIVE_DEVICE' } });
    }
    if (p === '/v1/me/player' && req.method === 'GET') {
      const c = player.current;
      const playing = !c.stoppedAt && !player.pausedAt;
      return send(200, {
        is_playing: playing,
        progress_ms: c.stoppedAt ? TRACK_MS : player.hold ? 1000 : Date.now() - c.startedAt,
        repeat_state: player.repeat,
        device: { id: 'fake-speaker', name: 'FakeSpeaker' },
        item: trackObj(c.uri),
      });
    }
    if (p === '/v1/me/player/queue' && req.method === 'GET') {
      return send(200, { currently_playing: trackObj(player.current.uri), queue: player.queue.map(trackObj) });
    }
    if (p === '/v1/me/player/queue' && req.method === 'POST') {
      const uri = url.searchParams.get('uri');
      // 本物もローカルファイルはキューに入れられない
      if (uri.startsWith('spotify:local:')) return send(400, { error: { status: 400, message: 'Unsupported uri kind' } });
      if (player.queue.includes(uri)) player.dupeQueueEvents.push(uri);
      player.queue.push(uri);
      // 本物のSpotifyは成功時にJSONでない文字列を返すことがあるので、それを真似る
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('yc2goXWrtwFAKE');
    }
    if (p === '/v1/me/player/next') {
      const next = player.queue.shift();
      if (next) playTrack(next);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('yc2goXWrtwFAKE');
    }
    if (p === '/v1/me/player/play') {
      const j = JSON.parse(body || '{}');
      if (j.uris && j.uris[0]) {
        if (j.uris[0].startsWith('spotify:local:')) return send(400, { error: { status: 400, message: 'Invalid track uri' } });
        playTrack(j.uris[0]);
      } else if (j.context_uri) {
        // 「プレイリストのN曲目から再生」(ローカルファイルを流す唯一の方法)
        player.contextPlays.push(PLAYLIST[j.offset.position]);
        playTrack(PLAYLIST[j.offset.position]);
      } else player.pausedAt = 0; // 止めたところから再生
      return send(204);
    }
    if (p === '/v1/me/player/pause') {
      if (player.pausedAt) return send(403, { error: { status: 403, message: 'Player command failed: Restriction violated', reason: 'UNKNOWN' } });
      player.pausedAt = Date.now();
      return send(204);
    }
    if (p === '/v1/me/player/seek') {
      player.current.startedAt = Date.now() - Number(url.searchParams.get('position_ms'));
      return send(204);
    }
    if (p === '/v1/me/player/repeat') {
      player.repeat = url.searchParams.get('state');
      return send(204);
    }
    if (p === '/v1/search') {
      // 2026年2月以降の仕様と同じく、limitが10を超えると400を返す
      if (Number(url.searchParams.get('limit')) > 10) return send(400, { error: { status: 400, message: 'Invalid limit' } });
      return send(200, { tracks: { items: ['S1', 'S2'].map((n) => trackObj('spotify:track:' + n)) } });
    }
    if (p === '/v1/me/playlists') {
      return send(200, {
        items: [
          { id: 'MYPLAYLIST000000001', name: 'Mine', owner: { id: 'host', display_name: 'Host' }, images: [] },
          { id: 'OTHERSPLAYLIST00001', name: 'Others', owner: { id: 'someone', display_name: 'X' }, images: [] },
          { id: LONG_ID, name: 'Long', owner: { id: 'host', display_name: 'Host' }, images: [] },
        ],
        next: null,
      });
    }
    if (p === `/v1/playlists/${LONG_ID}/items`) {
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Number(url.searchParams.get('limit') || 50);
      return send(200, {
        items: LONG.slice(offset, offset + limit).map((uri, i) => ({ item: LONG_REMOVED.has(offset + i) ? null : trackObj(uri) })),
        offset,
        limit,
        total: LONG.length,
      });
    }
    if (/^\/v1\/playlists\/[^/]+\/items$/.test(p)) {
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Number(url.searchParams.get('limit') || 50);
      return send(200, {
        items: PLAYLIST.slice(offset, offset + limit).map((uri) => ({ is_local: uri.startsWith('spotify:local:'), item: trackObj(uri) })),
        offset,
        next: offset + limit < PLAYLIST.length ? 'next' : null,
      });
    }
    if (/^\/v1\/playlists\/[^/]+\/tracks$/.test(p)) {
      // 旧API(2026年2月の仕様変更後は403)
      return send(403, { error: { status: 403, message: 'Forbidden' } });
    }
    return send(404, { error: { status: 404, message: 'fake: not found ' + p } });
  });
});

// ---------------------------------------------------------------------------
// サーバーの起動(クラウド版は wrangler dev、PC版は node server.js)
// ---------------------------------------------------------------------------

/** extra: テスト用に追加する設定(例: { QUIET_STOP_MS: '8000' }) */
function startServer(target, persistDir, extra = {}) {
  return target === 'pc' ? startPc(persistDir, extra) : startWorker(persistDir, extra);
}

function startPc(persistDir, extra = {}) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(WORKER_PORT),
      JAM_DATA_DIR: persistDir,
      SPOTIFY_CLIENT_ID: 'test-client',
      SPOTIFY_CLIENT_SECRET: 'test-secret',
      SPOTIFY_REDIRECT_URI: `${BASE}/callback`,
      ACCESS_CODE: CODE,
      HOST_CODE,
      POLL_INTERVAL_MS: '800',
      SPOTIFY_ACCOUNTS_BASE: `http://127.0.0.1:${FAKE_PORT}`,
      SPOTIFY_API_BASE: `http://127.0.0.1:${FAKE_PORT}/v1`,
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  child.getLog = () => log;
  return child;
}

function startWorker(persistDir, extra = {}) {
  const args = [
    'wrangler', 'dev',
    '--port', String(WORKER_PORT),
    '--ip', '127.0.0.1',
    '--persist-to', persistDir,
    '--var', 'SPOTIFY_CLIENT_ID:test-client',
    '--var', 'SPOTIFY_CLIENT_SECRET:test-secret',
    '--var', `ACCESS_CODE:${CODE}`,
    '--var', `HOST_CODE:${HOST_CODE}`,
    '--var', 'POLL_INTERVAL_MS:800',
    '--var', `SPOTIFY_ACCOUNTS_BASE:http://127.0.0.1:${FAKE_PORT}`,
    '--var', `SPOTIFY_API_BASE:http://127.0.0.1:${FAKE_PORT}/v1`,
    '--show-interactive-dev-session=false',
    ...Object.entries(extra).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
  ];
  // npx を挟むと停止シグナルが wrangler に届かないので、直接 node で起動する
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'node_modules', 'wrangler', 'bin', 'wrangler.js'), ...args.slice(1)], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // プロセスグループごと止められるようにする
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  child.getLog = () => log;
  return child;
}

async function waitForWorker(child) {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(BASE + '/');
      if (r.ok) return;
    } catch { /* まだ起動中 */ }
    await sleep(500);
  }
  throw new Error('サーバーが起動しませんでした:\n' + child.getLog().slice(-3000));
}

async function stopWorker(child) {
  const killGroup = (sig) => {
    try { process.kill(-child.pid, sig); } catch { /* 既に終了 */ }
  };
  if (child.exitCode === null) {
    killGroup('SIGINT');
    await new Promise((r) => {
      const t = setTimeout(() => { killGroup('SIGKILL'); r(); }, 5000);
      child.once('exit', () => { clearTimeout(t); r(); });
    });
  }
  killGroup('SIGKILL'); // workerd などの子プロセスも確実に止める
  // ポートが本当に空いたことを確かめる(古いサーバーに繋がって「再起動できた」と誤判定しないため)
  for (let i = 0; i < 40; i++) {
    try { await fetch(BASE + '/'); } catch { return; }
    await sleep(250);
  }
  throw new Error('サーバーが停止しませんでした');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = (p, opts = {}) =>
  fetch(BASE + p, { ...opts, redirect: 'manual', headers: { 'x-access-code': CODE, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
/** ホスト画面からの操作(ホスト用の合言葉を付ける) */
const hostApi = (p, opts = {}) => api(p, { ...opts, headers: { 'x-host-code': HOST_CODE, ...(opts.headers || {}) } });

// ---------------------------------------------------------------------------

let failures = 0;
async function step(name, fn) {
  try {
    await fn();
    console.log('  ✅ ' + name);
  } catch (e) {
    failures++;
    console.log('  ❌ ' + name + '\n     ' + (e.message || e));
  }
}

async function main() {
  console.log(TARGET === 'pc' ? 'PC版(node server.js)の通しテスト' : 'クラウド版(Cloudflare Workers)の通しテスト');
  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
  try {
    await fetch(BASE + '/');
    console.log(`  ❌ ポート ${BASE} が既に使われています(前回のサーバーが残っている可能性)`);
    process.exit(1);
  } catch { /* 空いている */ }
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jam-e2e-'));
  let worker = startServer(TARGET, persistDir);
  // 準備(ログイン・プレイリストの設定など)の間は曲を進めない。
  // 準備に時間がかかると、リクエストの前にプレイリストの曲が流れ始めて、結果が毎回変わってしまうため
  player.hold = true;

  try {
    await waitForWorker(worker);

    await step('画面(index.html)が配信される', async () => {
      const html = await (await fetch(BASE + '/')).text();
      assert.ok(html.includes('Jam Queue Manager'));
      assert.ok(html.includes('code-modal'), '合言葉の入力欄が無い');
    });

    await step('合言葉が無いとAPIは401', async () => {
      const r = await fetch(BASE + '/api/state');
      assert.strictEqual(r.status, 401);
      assert.strictEqual((await r.json()).needCode, true);
    });

    await step('ホストの操作は、みんな用の合言葉ではできない(ホスト用の合言葉が必要)', async () => {
      const r = await api('/api/host/members?clientId=x');
      assert.strictEqual(r.status, 403);
      assert.strictEqual((await r.json()).needHostCode, true);
      const login = await fetch(BASE + `/login?code=${CODE}`, { redirect: 'manual' });
      assert.strictEqual(login.status, 403, 'みんな用の合言葉でホストとしてログインできてしまう');
      const ok = await hostApi('/api/host/members?clientId=x');
      assert.strictEqual(ok.status, 200);
      assert.strictEqual((await ok.json()).hostCodeSet, true);
    });

    await step('ホストのログイン(OAuth)が完了する', async () => {
      const login = await fetch(BASE + `/login?code=${CODE}&hostCode=${HOST_CODE}`, { redirect: 'manual' });
      assert.strictEqual(login.status, 302);
      const loc = new URL(login.headers.get('location'));
      assert.strictEqual(loc.pathname, '/authorize');
      assert.strictEqual(loc.searchParams.get('redirect_uri'), `${BASE}/callback`);
      const state = loc.searchParams.get('state');
      const cb = await fetch(BASE + `/callback?code=AUTHCODE&state=${state}`, { redirect: 'manual' });
      assert.strictEqual(cb.status, 302, 'callbackが失敗: ' + (await cb.text()).slice(0, 300));
      const s = await (await api('/api/state')).json();
      assert.strictEqual(s.authorized, true);
      assert.strictEqual(s.host, 'Host');
    });

    await step('検索できる(limit上限の仕様変更に対応している)', async () => {
      const r = await api('/api/search?q=test');
      const j = await r.json();
      assert.strictEqual(r.status, 200, JSON.stringify(j));
      assert.deepStrictEqual(j.tracks.map((t) => t.name), ['S1', 'S2']);
    });

    await step('ホストのプレイリスト一覧は自分のものだけ', async () => {
      const j = await (await hostApi('/api/host/playlists')).json();
      assert.deepStrictEqual(j.playlists.map((p) => p.name), ['Mine', 'Long']);
    });

    await step('フォールバックのプレイリストを設定できる(/items を使う)', async () => {
      const r = await hostApi('/api/playlist', { method: 'POST', body: JSON.stringify({ playlist: 'MYPLAYLIST000000001', name: 'Mine' }) });
      const j = await r.json();
      assert.strictEqual(r.status, 200, JSON.stringify(j));
      assert.strictEqual(j.count, 4, 'ローカルファイルを含めて4曲のはず');
      const s = await (await api('/api/state')).json();
      assert.strictEqual(s.fallback.localCount, 1);
    });

    await step('ゲストがSpotify連携して、曲をお気に入りに追加できる', async () => {
      const login = await fetch(BASE + `/login?role=guest&clientId=guest1&code=${CODE}`, { redirect: 'manual' });
      const state = new URL(login.headers.get('location')).searchParams.get('state');
      const cb = await fetch(BASE + `/callback?code=G&state=${state}`, { redirect: 'manual' });
      assert.strictEqual(cb.status, 302);
      const me = await (await api('/api/me?clientId=guest1')).json();
      assert.strictEqual(me.connected, true);
      assert.strictEqual(me.canSave, true);
      const before = await (await api('/api/my/saved?clientId=guest1&uris=spotify:track:S1')).json();
      assert.deepStrictEqual(before.saved, { 'spotify:track:S1': false });
      const r = await api('/api/my/save', { method: 'POST', body: JSON.stringify({ clientId: 'guest1', uri: 'spotify:track:S1' }) });
      assert.strictEqual(r.status, 200, JSON.stringify(await r.json()));
      const after = await (await api('/api/my/saved?clientId=guest1&uris=spotify:track:S1')).json();
      assert.deepStrictEqual(after.saved, { 'spotify:track:S1': true });
    });

    await step('マイプレイリストにローカルファイルの曲が位置付きで出る(ホスト本人なら追加できる)', async () => {
      const j = await (await api('/api/my/playlist-tracks?clientId=guest1&id=MYPLAYLIST000000001')).json();
      const local = j.tracks.find((t) => t.local);
      assert.ok(local, 'ローカルファイルの曲が無い');
      assert.strictEqual(local.pos, 1);
      assert.strictEqual(local.contextUri, 'spotify:playlist:MYPLAYLIST000000001');
      // 偽のSpotifyでは、ゲストもホストと同じアカウント
      assert.strictEqual(j.localAllowed, true);
    });

    await step('長いプレイリスト(230曲・途中に削除済みの曲あり)も最後まで読める', async () => {
      const uris = [];
      let offset = 0;
      for (let pages = 0; offset != null && pages < 20; pages++) {
        const r = await api(`/api/my/playlist-tracks?clientId=guest1&id=${LONG_ID}&offset=${offset}`);
        const j = await r.json();
        assert.strictEqual(r.status, 200, JSON.stringify(j));
        uris.push(...j.tracks.map((t) => t.uri));
        offset = j.nextOffset;
      }
      assert.strictEqual(offset, null, '最後まで読み終わらない');
      assert.strictEqual(uris.length, 230 - LONG_REMOVED.size, `${uris.length}曲しか読めていない`);
      assert.strictEqual(new Set(uris).size, uris.length, '同じ曲が重複している');
      assert.strictEqual(uris[uris.length - 1], 'spotify:track:L229');
    });

    await step('リクエストを追加できる', async () => {
      // 友だちがリクエストを始める時点では、ホストのSpotifyで曲が流れている
      player.current = { uri: 'spotify:track:start', startedAt: Date.now() };
      player.hold = false;
      const add = (n, user, clientId) =>
        api('/api/queue', { method: 'POST', body: JSON.stringify({ uri: 'spotify:track:' + n, name: n, user, clientId }) });
      for (const [n, u, c] of [['A1', 'taro', 'c1'], ['A2', 'taro', 'c1'], ['B1', 'hana', 'c2']]) {
        const r = await add(n, u, c);
        assert.strictEqual(r.status, 200);
      }
      const s = await (await api('/api/state')).json();
      assert.strictEqual(s.pending.length, 3);
    });

    await step('同じ名前は別のスマホでは使えない', async () => {
      const r = await api('/api/name', { method: 'POST', body: JSON.stringify({ name: 'taro', clientId: 'c3' }) });
      assert.strictEqual(r.status, 409);
      const ok = await api('/api/name', { method: 'POST', body: JSON.stringify({ name: 'ken', clientId: 'c3' }) });
      assert.strictEqual(ok.status, 200);
    });

    await step('ライブ配信(SSE)で状態が届く', async () => {
      const ctrl = new AbortController();
      const r = await fetch(BASE + `/api/events?code=${CODE}`, { signal: ctrl.signal });
      assert.strictEqual(r.status, 200);
      assert.ok(r.headers.get('content-type').includes('text/event-stream'));
      const reader = r.body.getReader();
      const { value } = await reader.read();
      const text = new TextDecoder().decode(value);
      ctrl.abort();
      assert.ok(text.startsWith('data: '), text.slice(0, 100));
      assert.ok(JSON.parse(text.slice(6)).authorized);
    });

    await step('ホスト画面: 画面を開いている人が分かり、閉じると「開いていない」になる', async () => {
      const host = await fetch(BASE + '/host', { redirect: 'manual' });
      assert.strictEqual(host.status, 302);
      assert.ok(host.headers.get('location').endsWith('/#host'), host.headers.get('location'));
      const members = async () => (await (await hostApi('/api/host/members?clientId=viewer')).json()).members;
      const ken = (list) => list.find((m) => m.name === 'ken');
      const ctrl = new AbortController();
      const r = await fetch(BASE + `/api/events?code=${CODE}&clientId=c3`, { signal: ctrl.signal });
      await r.body.getReader().read();
      assert.ok(ken(await members()).online, '画面を開いているのに「開いている」になっていない');
      ctrl.abort();
      // 閉じたことに気づくまで、ホスト画面の更新(5秒ごと)数回分は待つ
      let online = true;
      for (let i = 0; i < 6 && online; i++) {
        await sleep(1500);
        online = ken(await members()).online;
      }
      assert.strictEqual(online, false, '画面を閉じても「開いている」のまま');
    });

    await step('ホスト画面から、友だちのSpotify連携を解除(ログアウト)できる', async () => {
      const list = (await (await hostApi('/api/host/members?clientId=viewer')).json()).members;
      const g = list.find((m) => m.spotify);
      assert.ok(g, '連携中の友だちが一覧に無い: ' + JSON.stringify(list));
      const denied = await api('/api/host/kick', { method: 'POST', body: JSON.stringify({ clientId: 'c1', key: g.key }) });
      assert.strictEqual(denied.status, 403, 'みんな用の合言葉で解除できてしまう');
      const r = await hostApi('/api/host/kick', { method: 'POST', body: JSON.stringify({ clientId: 'viewer', key: g.key }) });
      assert.strictEqual(r.status, 200, JSON.stringify(await r.json()));
      const me = await (await api('/api/me?clientId=guest1')).json();
      assert.strictEqual(me.connected, false, '解除したのに連携したまま');
    });

    await step('ホスト画面から、Spotify連携していない人も一覧から消せる(名前を入れ直せば戻れる)', async () => {
      const members = async () => (await (await hostApi('/api/host/members?clientId=viewer')).json()).members;
      const ken = (await members()).find((m) => m.name === 'ken');
      assert.ok(ken && !ken.spotify, 'ken が一覧に無い');
      const r = await hostApi('/api/host/remove', { method: 'POST', body: JSON.stringify({ clientId: 'viewer', key: ken.key }) });
      assert.strictEqual(r.status, 200, JSON.stringify(await r.json()));
      assert.ok(!(await members()).find((m) => m.key === ken.key), '消したのに一覧に残っている');
      const s = await (await api('/api/state')).json();
      assert.ok(s.removed.includes(ken.key), '本人の画面に知らせる印が無い');
      const add = await api('/api/queue', { method: 'POST', body: JSON.stringify({ uri: 'spotify:track:K1', name: 'K1', user: 'ken', clientId: 'c3' }) });
      assert.strictEqual(add.status, 403, '消された人が曲を追加できてしまう');
      const back = await api('/api/name', { method: 'POST', body: JSON.stringify({ name: 'ken', clientId: 'c3', rejoin: true }) });
      assert.strictEqual(back.status, 200);
      assert.ok((await members()).find((m) => m.key === ken.key), '名前を入れ直しても戻らない');
    });

    console.log('  … 画面を誰も開いていない状態で、曲が流れるのを待ちます(約45秒)');
    await sleep(TRACK_MS * 7 + 3000);

    await step('画面を閉じていても、交通整理された順に再生が進む', async () => {
      const played = player.playLog.filter((u) => u !== 'spotify:track:start').map((u) => u.split(':').pop());
      // taro → hana → taro の順(同じ人が連続しない)、その後プレイリストへ
      const why = () => '\n' + worker.getLog().split('\n').filter((l) => /\[(alarm|player|queue|local|poll|spotify)\]/.test(l)).slice(-25).join('\n') + '\n' + player.trace.slice(-40).join('\n');
      assert.deepStrictEqual(played.slice(0, 3), ['A1', 'B1', 'A2'], '再生順: ' + played.join(', ') + why());
      // その後はプレイリストの順(ローカルファイルの曲も順番通り)
      assert.deepStrictEqual(played.slice(3, 6), ['P1', 'L1', 'P2'], '再生順: ' + played.join(', '));
      assert.deepStrictEqual(player.contextPlays, [LOCAL], 'ローカルファイルの流し方が想定外: ' + JSON.stringify(player.contextPlays) + ' 再生順: ' + played.join(', '));
    });

    await step('同じ曲を二重にキューへ入れていない', async () => {
      assert.deepStrictEqual(player.dupeQueueEvents, []);
    });

    await step('Spotifyに投入済みの曲が「次に再生」の先頭に投入済みとして出ている', async () => {
      const s = await (await api('/api/state')).json();
      assert.ok(s.queuedTrack, '投入済みの曲が無い');
      assert.strictEqual(s.preview[0].id, s.queuedTrack.id, '先頭が投入済みの曲ではない: ' + s.preview[0].name);
      assert.strictEqual(s.preview[0].queued, true);
      if (s.queuedTrack.local) assert.strictEqual(player.queue.length, 0, 'ローカルファイルの前に別の曲がキューにある');
      else assert.strictEqual(s.preview[0].uri, player.queue[0], 'Spotifyの実際のキューと食い違っている');
    });

    await step('Spotifyの応答が原因のエラーが画面に出ていない', async () => {
      const s = await (await api('/api/state')).json();
      assert.ok(!s.pollError, 'エラー表示: ' + s.pollError);
    });

    await step('Spotifyのキューには常に次の1曲だけが載っている', async () => {
      assert.ok(player.queue.length <= 1, 'キューの曲数: ' + player.queue.length);
    });

    await step('「再生中」のボタンで、止める・再生する・次へ・戻る(ホストだけ)', async () => {
      const press = (f, action) =>
        action === 'next' ? f('/api/skip', { method: 'POST', body: '{}' }) : f('/api/host/player', { method: 'POST', body: JSON.stringify({ action }) });
      const playback = async () => (await (await api('/api/state')).json()).playback;
      assert.strictEqual((await press(api, 'pause')).status, 403, 'みんな用の合言葉で止められてしまう');
      assert.strictEqual((await press(hostApi, 'pause')).status, 200);
      assert.ok(player.pausedAt, 'Spotifyが止まっていない');
      assert.strictEqual((await playback()).isPlaying, false);
      const held = player.current.uri;
      await sleep(TRACK_MS + 1000);
      assert.strictEqual(player.current.uri, held, '止めている間に曲が進んだ');
      assert.strictEqual((await press(hostApi, 'resume')).status, 200);
      assert.strictEqual((await playback()).isPlaying, true);
      assert.strictEqual(player.current.uri, held, '再生し直したら別の曲になった');
      // 次へ → すぐ戻る: 元の曲に戻る
      await press(hostApi, 'next');
      const first = player.current.uri;
      await press(hostApi, 'next');
      assert.notStrictEqual(player.current.uri, first);
      const back = await press(hostApi, 'back');
      assert.strictEqual(back.status, 200, JSON.stringify(await back.json()));
      assert.strictEqual(player.current.uri, first, '前の曲に戻らない');
      await sleep(2500);
      assert.strictEqual(player.current.uri, first, '戻った曲がすぐ切られた');
    });

    // 再起動しても状態(ログイン・履歴)が残ることを確認する
    await stopWorker(worker);
    worker = startServer(TARGET, persistDir);
    await waitForWorker(worker);

    await step('再起動してもログイン状態とプレイリスト設定が残っている', async () => {
      const s = await (await api('/api/state')).json();
      assert.strictEqual(s.authorized, true, '再ログインが必要になっている');
      assert.strictEqual(s.fallback && s.fallback.count, 4, 'プレイリスト設定が消えている');
      // クラウド版は再生履歴(公平さの判定材料)も保存する
      if (TARGET === 'worker') assert.ok(s.history.length >= 3, '履歴が消えている: ' + s.history.length);
    });

    await step('再起動後もポーリングが自動で再開する', async () => {
      const before = player.playLog.length;
      await sleep(TRACK_MS * 2 + 1000);
      assert.ok(player.playLog.length > before, '再起動後に再生が進んでいない');
      assert.deepStrictEqual(player.dupeQueueEvents, []);
    });

    await step('Spotifyに長く止められたら、その間は一切呼ばず(再起動しても)、再開時刻を画面に出す', async () => {
      player.blockSeconds = 7200; // 2時間待て
      const before = player.requestCount;
      let s = null;
      for (let i = 0; i < 20 && !(s && s.rateLimitMs); i++) {
        await sleep(500);
        s = await (await api('/api/state')).json();
      }
      assert.ok(s.rateLimitMs > 7000 * 1000, '画面に残り時間が出ない: ' + JSON.stringify(s.rateLimitMs));
      const hit = player.requestCount;
      assert.ok(hit > before, '429になっていない');
      // 以前は「10分」で切り上げていたので、2時間の指定でも途中で呼んでいた
      await sleep(4000);
      const search = await api('/api/search?q=test');
      assert.strictEqual(search.status, 429);
      assert.strictEqual(player.requestCount, hit, '止められている間にSpotifyを呼んだ');
      await stopWorker(worker);
      worker = startServer(TARGET, persistDir);
      await waitForWorker(worker);
      await sleep(3000);
      assert.strictEqual(player.requestCount, hit, '再起動したら、止められている間なのにSpotifyを呼んだ');
      s = await (await api('/api/state')).json();
      assert.ok(s.rateLimitMs > 7000 * 1000, '再起動したら待ち時間を忘れた');
      player.blockSeconds = 0;
    });

    await step('ホストの連携を解除すると、Spotifyへのアクセスが止まる(再起動後も)', async () => {
      const r = await hostApi('/api/host/disconnect', { method: 'POST' });
      assert.strictEqual(r.status, 200);
      const s = await (await api('/api/state')).json();
      assert.strictEqual(s.authorized, false);
      await sleep(3000); // 解除の直前に始まっていた確認が終わるのを待つ
      const before = player.requestCount;
      await sleep(TRACK_MS + 2000);
      assert.strictEqual(player.requestCount, before, '解除後もSpotifyにアクセスしている');
      await stopWorker(worker);
      worker = startServer(TARGET, persistDir);
      await waitForWorker(worker);
      const s2 = await (await api('/api/state')).json();
      assert.strictEqual(s2.authorized, false, '再起動したら連携が戻ってしまった');
      await sleep(2000);
      assert.strictEqual(player.requestCount, before, '再起動後にSpotifyにアクセスしている');
    });
  } catch (e) {
    failures++;
    console.log('  ❌ 予期しないエラー: ' + (e.stack || e));
  } finally {
    if (failures) console.log('\n--- サーバーのログ(末尾) ---\n' + worker.getLog().slice(-4000));
    await stopWorker(worker);
    fake.close();
    fs.rmSync(persistDir, { recursive: true, force: true });
  }

  console.log(failures === 0 ? '\nすべて成功' : `\n${failures}件失敗`);
  process.exit(failures === 0 ? 0 : 1);
}

if (require.main === module) main();

module.exports = { fake, player, FAKE_PORT, BASE, CODE, HOST_CODE, startServer, waitForWorker, stopWorker };
