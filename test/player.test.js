'use strict';

/**
 * 実機のSpotifyなしで再生監視ループを検証するテスト。
 * global.fetch を偽のSpotifyプレイヤーに差し替えて動かす。
 *
 *   node test/player.test.js
 */

const assert = require('assert');

// ---------------------------------------------------------------------------
// 偽のSpotifyプレイヤー
// ---------------------------------------------------------------------------

function createFakePlayer() {
  const p = {
    current: null, // { uri, duration_ms }
    progressMs: 0,
    isPlaying: true,
    repeatState: 'off',
    queue: [], // [{ uri }]
    /** 曲が実際に再生され始めた順の記録 */
    playLog: [],
    /**
     * 「すでにキューに入っている曲を、もう一度キューに入れた」回数。
     * これが起きると同じ曲が連続再生される(報告された不具合の本体)。
     */
    dupeQueueEvents: [],
    apiCalls: [],
    /** Spotifyのキューに同時に溜まった曲数の最大値(1を超えたら積み上がっている) */
    maxQueueLength: 0,
    /** 応答の癖の再現用 */
    textReplies: false,
    queuePostLies: false,
    queuePostFails: 0,
    /** ホストがSpotifyで再生しているプレイリスト等: { tracks: [uri], index } */
    context: null,
    /** 次の1回だけ 429(アクセス制限)を返す: { path, retryAfter } */
    rateLimitOnce: null,
    /** キューに入れられない曲(地域で再生不可・削除済みなど) */
    rejectUris: new Set(),
    /** キュー投入のエラーメッセージ(端末なし等の再現用) */
    rejectMessage: 'Non existing id',
    /** 地域による曲IDの差し替え(relinking): { 元のURI: 実際に再生されるURI } */
    relink: {},
    /** キュー投入の応答を遅らせる(ミリ秒) */
    postDelayMs: 0,
  };

  /** ホストがSpotifyアプリでプレイリストの index 番目の曲から再生を始める */
  p.playFromContext = (uris, index = 0) => {
    p.context = { tracks: uris, index };
    p.play(uris[index]);
  };

  /** キューが空のときに流れる「再生中のプレイリストの続き」 */
  p.nextFromContext = () => {
    if (!p.context || p.context.index + 1 >= p.context.tracks.length) return null;
    p.context.index++;
    return p.context.tracks[p.context.index];
  };

  p.defaultDurationMs = 180000;
  p.play = (uri, durationMs) => {
    p.current = { uri, duration_ms: durationMs || p.defaultDurationMs };
    p.progressMs = 0;
    p.playLog.push(uri);
  };

  /** 再生を進める。曲が終わったらキューの先頭へ(リピート中は同じ曲を再生) */
  p.advance = (ms) => {
    if (!p.current || !p.isPlaying) return;
    p.progressMs += ms;
    if (p.progressMs >= p.current.duration_ms) {
      if (p.repeatState === 'track') {
        p.play(p.current.uri, p.current.duration_ms);
      } else if (p.queue.length) {
        const next = p.queue.shift();
        p.play(next.uri, next.duration_ms);
      } else {
        const ctxNext = p.nextFromContext();
        if (ctxNext) {
          p.play(ctxNext);
        } else {
          p.progressMs = p.current.duration_ms;
          p.isPlaying = false;
        }
      }
    }
  };

  return p;
}

function installFakeFetch(player) {
  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/v1/, '');
    const method = (opts.method || 'GET').toUpperCase();
    player.apiCalls.push(`${method} ${p}`);

    const json = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      text: async () => (obj === null ? '' : JSON.stringify(obj)),
    });

    if (player.rateLimitOnce && player.rateLimitOnce.path === p) {
      const retryAfter = String(player.rateLimitOnce.retryAfter);
      player.rateLimitOnce = null;
      return {
        ok: false,
        status: 429,
        headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? retryAfter : null) },
        text: async () => '',
      };
    }

    if (p === '/me/player' && method === 'GET') {
      if (!player.current) return json(null, 204);
      const relinked = player.relink[player.current.uri];
      return json({
        is_playing: player.isPlaying,
        progress_ms: player.progressMs,
        repeat_state: player.repeatState,
        device: { name: 'FakeDevice' },
        item: {
          uri: relinked || player.current.uri,
          linked_from: relinked ? { uri: player.current.uri } : undefined,
          id: player.current.uri.split(':').pop(),
          name: player.current.uri.split(':').pop(),
          duration_ms: player.current.duration_ms,
          artists: [{ name: 'Artist' }],
          album: { images: [{ url: 'http://img' }] },
        },
      });
    }

    if (p === '/me/player/queue' && method === 'GET') {
      // 本物と同じく、自分で入れた曲の後ろに「再生中のプレイリストの続き」も並び、
      // 件数が少ないと同じ曲を繰り返して20件近くまで埋めて返す
      const upcoming = player.context ? player.context.tracks.slice(player.context.index + 1) : [];
      let items = [...player.queue.map((t) => t.uri), ...upcoming];
      if (items.length && player.paddedQueue) {
        const base = items;
        while (items.length < 20) items = items.concat(base).slice(0, 20);
      }
      return json({
        currently_playing: player.current ? { uri: player.current.uri } : null,
        queue: items.map((uri) =>
          player.relink[uri] ? { uri: player.relink[uri], linked_from: { uri }, name: uri } : { uri, name: uri }
        ),
      });
    }

    if (p === '/me/player/queue' && method === 'POST') {
      const uri = u.searchParams.get('uri');
      if (player.postDelayMs) await new Promise((r) => setTimeout(r, player.postDelayMs));
      if (player.rejectUris.has(uri)) {
        return json({ error: { status: 404, message: player.rejectMessage } }, 404);
      }
      // 本当に失敗するケース(キューに入らない)
      if (player.queuePostFails > 0) {
        player.queuePostFails--;
        return json({ error: { status: 502, message: 'Bad gateway' } }, 502);
      }
      if (player.queue.some((t) => t.uri === uri)) player.dupeQueueEvents.push(uri);
      player.queue.push({ uri });
      player.maxQueueLength = Math.max(player.maxQueueLength, player.queue.length);
      // 成功しているのにエラーを返すケース
      if (player.queuePostLies) return json({ error: { status: 502, message: 'Bad gateway' } }, 502);
      // 成功時にJSONでない文字列を返すケース(本物のSpotifyで実際に起きた)
      if (player.textReplies) return { ok: true, status: 200, text: async () => 'yc2goXWrtwFAKE' };
      return json(null, 204);
    }

    if (p === '/me/player/next' && method === 'POST') {
      if (player.queue.length) {
        const next = player.queue.shift();
        player.play(next.uri, next.duration_ms);
      } else {
        const ctxNext = player.nextFromContext();
        if (ctxNext) player.play(ctxNext);
      }
      if (player.textReplies) return { ok: true, status: 200, text: async () => 'yc2goXWrtwFAKE' };
      return json(null, 204);
    }

    if (p === '/me/player/play' && method === 'PUT') {
      const body = JSON.parse(opts.body || '{}');
      if (body.uris && body.uris.length) {
        player.context = null; // 曲を直接指定して再生すると、元のプレイリストの続きは無くなる
        player.play(body.uris[0]);
      }
      player.isPlaying = true;
      return json(null, 204);
    }

    if (p === '/me/player/repeat' && method === 'PUT') {
      player.repeatState = u.searchParams.get('state');
      return json(null, 204);
    }

    if (p === '/me') return json({ display_name: 'Host' });

    return json({ error: { status: 404, message: 'not found in fake: ' + p } }, 404);
  };
}

// ---------------------------------------------------------------------------

const { JamRoom } = require('../core/room.js');

// テストごとに新しい部屋を作る(PC版・クラウド版の共通ロジックを直接検証する)
let room = null;
const quietLog = { log() {}, warn() {}, error() {} };
const pollTick = () => room.pollTick();
const _state = {
  setTokens: (t) => {
    room.tokens = t;
    room.hostProfile = { id: 'host', display_name: 'Host' };
  },
  setFallback: (f) => {
    room.fallback = f;
  },
  addPending: (t) => {
    room.pending.push(t);
  },
  get: () => ({ pending: room.pending, queuedTrack: room.queuedTrack, history: room.history }),
  reset: () => {
    room = new JamRoom({ clientId: 'id', clientSecret: 'secret', log: quietLog });
  },
};

let addSeq = 0;
function req(name, user, clientId) {
  return {
    id: 'id-' + name,
    uri: 'spotify:track:' + name,
    name,
    artists: 'Artist',
    image: null,
    durationMs: 180000,
    addedBy: user,
    clientId,
    addedAt: ++addSeq, // 追加順を決定的にする
  };
}

/** 実際の再生をシミュレートしながらポーリングを回す */
async function simulate(player, { seconds, stepMs = 3000 }) {
  const steps = Math.ceil((seconds * 1000) / stepMs);
  for (let i = 0; i < steps; i++) {
    await pollTick();
    player.advance(stepMs);
  }
  await pollTick();
}

function setupTokens() {
  _state.setTokens({
    access_token: 'fake',
    refresh_token: 'fake',
    expires_at: Date.now() + 3600 * 1000,
  });
}

let failures = 0;
async function test(name, fn) {
  _state.reset();
  setupTokens();
  try {
    await fn();
    console.log('  ✅ ' + name);
  } catch (e) {
    failures++;
    console.log('  ❌ ' + name + '\n     ' + (e.message || e));
  }
}

function assertNoDuplicateQueueing(player) {
  assert.deepStrictEqual(
    player.dupeQueueEvents,
    [],
    'キューに残っている曲を再度投入した: ' + player.dupeQueueEvents.join(', ')
  );
}

// ---------------------------------------------------------------------------

(async () => {
  console.log('再生監視ループのテスト');

  await test('通常再生: 曲が重複投入されず、順番に再生される', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');

    _state.addPending(req('A1', 'taro', 'c1'));
    _state.addPending(req('B1', 'hana', 'c2'));
    _state.addPending(req('A2', 'taro', 'c1'));

    await simulate(player, { seconds: 60 * 12 });

    assertNoDuplicateQueueing(player);
    const played = player.playLog.filter((u) => u !== 'spotify:track:start');
    assert.deepStrictEqual(
      played,
      ['spotify:track:A1', 'spotify:track:B1', 'spotify:track:A2'],
      '再生順が想定と異なる: ' + played.join(', ')
    );
    assert.strictEqual(_state.get().pending.length, 0, 'pendingが残っている');
  });

  await test('同じ人が連続しないよう交互に再生される', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');

    for (const n of ['A1', 'A2', 'A3']) _state.addPending(req(n, 'taro', 'c1'));
    for (const n of ['B1', 'B2']) _state.addPending(req(n, 'hana', 'c2'));

    await simulate(player, { seconds: 60 * 18 });

    assertNoDuplicateQueueing(player);
    const played = player.playLog.filter((u) => u !== 'spotify:track:start');
    const owners = played.map((u) => (u.includes(':A') ? 'taro' : 'hana'));
    // hanaの曲が尽きるまでは連続しないこと
    const firstFour = owners.slice(0, 4);
    for (let i = 1; i < firstFour.length; i++) {
      assert.notStrictEqual(
        firstFour[i],
        firstFour[i - 1],
        '同じ人の曲が連続した: ' + owners.join(',')
      );
    }
  });

  await test('ポーリングが多重に呼ばれても二重投入しない', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    // 残り10秒 = 投入タイミングの曲を再生中にする
    player.play('spotify:track:start', 180000);
    player.progressMs = 170000;

    _state.addPending(req('A1', 'taro', 'c1'));

    // 同時に5本のポーリングを走らせる(以前はここで同じ曲が5回キューに入った)
    await Promise.all([pollTick(), pollTick(), pollTick(), pollTick(), pollTick()]);

    assertNoDuplicateQueueing(player);
    assert.strictEqual(player.queue.length, 1, 'キューの曲数が1ではない');
  });

  await test('常に次の1曲がキューに載っている(曲の序盤でも)', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start', 180000);
    player.progressMs = 1000; // 再生が始まった直後

    _state.addPending(req('A1', 'taro', 'c1'));
    await pollTick();

    assert.strictEqual(player.queue.length, 1, '曲の序盤で次の曲が用意されていない');
    assert.strictEqual(player.queue[0].uri, 'spotify:track:A1');
  });

  await test('曲の序盤でスキップしても意図した次の曲が流れる', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start', 180000);
    player.progressMs = 1000;

    _state.addPending(req('A1', 'taro', 'c1'));
    await pollTick(); // ここでA1がキューに載る

    // ユーザーがSpotifyアプリでスキップ(キュー先頭が再生される)
    await global.fetch('https://api.spotify.com/v1/me/player/next', { method: 'POST' });
    assert.strictEqual(player.current.uri, 'spotify:track:A1', 'スキップ先が意図した曲でない');

    await pollTick();
    assertNoDuplicateQueueing(player);
    assert.strictEqual(_state.get().pending.length, 0, 'A1がリクエスト一覧から消えていない');
  });

  await test('リピート再生は自動でオフになる', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');
    player.repeatState = 'track';

    await pollTick();

    assert.strictEqual(player.repeatState, 'off', 'リピートがオフになっていない');
  });

  await test('再生中と同じ曲をリクエストしても無限ループしない', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    // いま流れている曲と同じ曲をリクエストするケース(報告された不具合の再現)
    player.play('spotify:track:SAME', 180000);

    _state.addPending(req('SAME', 'taro', 'c1'));
    _state.addPending(req('NEXT', 'hana', 'c2'));

    await simulate(player, { seconds: 60 * 12 });

    assertNoDuplicateQueueing(player);
    const sameCount = player.playLog.filter((u) => u === 'spotify:track:SAME').length;
    assert.ok(sameCount <= 2, '同じ曲が繰り返し再生された(回数: ' + sameCount + ')');
    assert.ok(
      player.playLog.includes('spotify:track:NEXT'),
      '次のリクエストが再生されなかった: ' + player.playLog.join(', ')
    );
    assert.strictEqual(_state.get().pending.length, 0, 'pendingが残っている');
  });

  await test('リクエストが無いときはフォールバックのプレイリストが流れる', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');

    _state.setFallback({
      id: 'pl',
      name: 'Fallback',
      image: null,
      tracks: [
        { uri: 'spotify:track:P1', name: 'P1', artists: '', image: null, durationMs: 180000 },
        { uri: 'spotify:track:P2', name: 'P2', artists: '', image: null, durationMs: 180000 },
      ],
      pointer: 0,
    });

    await simulate(player, { seconds: 60 * 9 });

    assertNoDuplicateQueueing(player);
    const played = player.playLog.filter((u) => u !== 'spotify:track:start');
    assert.deepStrictEqual(
      played.slice(0, 2),
      ['spotify:track:P1', 'spotify:track:P2'],
      'プレイリストが順に流れていない: ' + played.join(', ')
    );
  });

  const threeTracks = () => ({
    id: 'pl',
    name: 'Fallback',
    image: null,
    tracks: ['P1', 'P2', 'P3', 'P4', 'P5'].map((n) => ({
      uri: 'spotify:track:' + n, name: n, artists: '', image: null, durationMs: 180000,
    })),
    pointer: 0,
  });
  const playedAfterStart = (player) =>
    player.playLog.filter((u) => u !== 'spotify:track:start').map((u) => u.split(':').pop());

  console.log('Spotifyの応答の癖への耐性');

  await test('成功時に文字列が返ってきても、1曲の間にキューへ入るのは1曲だけ', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.textReplies = true;
    player.play('spotify:track:start');
    _state.setFallback(threeTracks());
    _state.addPending(req('A1', 'taro', 'c1'));

    await simulate(player, { seconds: 60 * 10 });

    assert.strictEqual(player.maxQueueLength, 1, 'キューに曲が積み上がった: 最大' + player.maxQueueLength + '曲');
    assert.deepStrictEqual(playedAfterStart(player).slice(0, 3), ['A1', 'P1', 'P2']);
    assert.strictEqual(room.pollErr, null, 'エラー表示が出ている: ' + room.pollErr);
  });

  await test('投入がエラー応答でも実際は入っていた場合、重ねて投入しない', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.queuePostLies = true;
    player.play('spotify:track:start');
    _state.setFallback(threeTracks());

    await simulate(player, { seconds: 60 * 10 });

    assert.strictEqual(player.maxQueueLength, 1, 'キューに曲が積み上がった: 最大' + player.maxQueueLength + '曲');
    assertNoDuplicateQueueing(player);
    assert.deepStrictEqual(playedAfterStart(player).slice(0, 3), ['P1', 'P2', 'P3'], 'プレイリストの曲が飛ばされた');
  });

  await test('投入が本当に失敗した場合は、プレイリストの曲を飛ばさずにやり直す', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.queuePostFails = 1; // 最初の1回だけ失敗
    player.play('spotify:track:start');
    _state.setFallback(threeTracks());

    await simulate(player, { seconds: 60 * 7 });

    assert.strictEqual(player.maxQueueLength, 1);
    assert.deepStrictEqual(playedAfterStart(player).slice(0, 2), ['P1', 'P2'], 'プレイリストの曲が飛ばされた');
  });

  await test('安全装置: どんな状況でも1曲の間に3曲以上はキューに入れない', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');
    _state.setFallback(threeTracks());
    // 投入したはずの曲を毎回忘れてしまう異常事態を作る
    for (let i = 0; i < 10; i++) {
      room.queuedTrack = null;
      room.fallback.pointer = i % 5;
      await pollTick();
    }
    assert.ok(player.queue.length <= 2, '安全装置が効いていない: ' + player.queue.length + '曲');
  });

  console.log('ホストがSpotifyでプレイリストを流している場合');

  const plUris = (prefix, n) => Array.from({ length: n }, (_, i) => `spotify:track:${prefix}${i + 1}`);
  const fallbackOf = (uris) => ({
    id: 'pl', name: 'Fallback', image: null, pointer: 0,
    tracks: uris.map((uri) => ({ uri, name: uri.split(':').pop(), artists: '', image: null, durationMs: 180000 })),
  });
  const names = (uris) => uris.map((u) => u.split(':').pop());
  const corrections = (player) => player.apiCalls.filter((c) => c === 'PUT /me/player/play').length;

  await test('ホストが同じプレイリストを1曲目から流しても、1曲目を2回続けて流さない', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.paddedQueue = true;
    const uris = plUris('P', 5);
    _state.setFallback(fallbackOf(uris));
    player.playFromContext(uris, 0);

    await simulate(player, { seconds: 60 * 10 });

    assert.deepStrictEqual(names(player.playLog).slice(0, 4), ['P1', 'P2', 'P3', 'P4']);
    assert.strictEqual(corrections(player), 0, '曲の切り替え直しが発生した');
  });

  await test('ホストがプレイリストの途中の曲から流したら、その続きから流す', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.paddedQueue = true;
    const uris = plUris('P', 5);
    _state.setFallback(fallbackOf(uris));
    player.playFromContext(uris, 2); // 3曲目から

    await simulate(player, { seconds: 60 * 10 });

    assert.deepStrictEqual(names(player.playLog).slice(0, 4), ['P3', 'P4', 'P5', 'P1']);
    assert.strictEqual(corrections(player), 0, '曲の切り替え直しが発生した');
  });

  await test('リクエスト曲が再生中のプレイリストの先の方にあっても、ちゃんと次に流れる', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.paddedQueue = true;
    const uris = plUris('X', 5);
    player.playFromContext(uris, 0);
    _state.addPending(req('X4', 'taro', 'c1')); // プレイリストの4曲目と同じ曲をリクエスト

    await simulate(player, { seconds: 60 * 4 });

    // 以前は「もうキューにある」と誤解して投入せず、X2が流れ始めてからX4に切り替え直していた
    assert.deepStrictEqual(names(player.playLog).slice(0, 2), ['X1', 'X4'], names(player.playLog).join(','));
    assert.strictEqual(corrections(player), 0, '曲の切り替え直しが発生した');
  });

  console.log('Spotifyのアクセス制限');

  await test('「アクセスが多すぎる」(429)と言われたら、指定された時間は呼ばずに待つ', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');
    let clock = 1_000_000;
    room.now = () => clock;
    room.tokens.expires_at = clock + 3600e3;
    player.rateLimitOnce = { path: '/me/player', retryAfter: 5 };

    await pollTick();
    assert.ok(/待って/.test(room.pollErr || ''), 'エラー表示: ' + room.pollErr);
    const callsAfterLimit = player.apiCalls.length;

    clock += 3000; // まだ制限中
    await pollTick();
    assert.strictEqual(player.apiCalls.length, callsAfterLimit, '制限中にSpotifyを呼んでしまった');

    clock += 3000; // 制限が解けた
    await pollTick();
    assert.ok(player.apiCalls.length > callsAfterLimit, '制限が解けても再開しない');
    assert.strictEqual(room.pollErr, null);
  });

  console.log('再生できない曲・地域差し替え・同時操作');

  await test('プレイリストに再生できない曲があっても止まらずに飛ばす', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');
    const uris = plUris('P', 4);
    _state.setFallback(fallbackOf(uris));
    player.rejectUris.add('spotify:track:P2');

    await simulate(player, { seconds: 60 * 10 });

    assert.deepStrictEqual(names(player.playLog).slice(1, 4), ['P1', 'P3', 'P4'], names(player.playLog).join(','));
    assert.ok(/P2/.test(room.notice && room.notice.text), 'お知らせが出ていない');
  });

  await test('再生できない曲のリクエストは取り下げて、次のリクエストに進む', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');
    _state.addPending(req('BAD', 'taro', 'c1'));
    _state.addPending(req('GOOD', 'hana', 'c2'));
    player.rejectUris.add('spotify:track:BAD');

    await simulate(player, { seconds: 60 * 4 });

    assert.ok(!player.playLog.includes('spotify:track:BAD'));
    assert.ok(player.playLog.includes('spotify:track:GOOD'), names(player.playLog).join(','));
    assert.strictEqual(_state.get().pending.length, 0);
  });

  await test('「端末が見つからない」等のエラーではリクエストを取り下げない', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');
    _state.addPending(req('A1', 'taro', 'c1'));
    player.rejectUris.add('spotify:track:A1');
    player.rejectMessage = 'Player command failed: No active device found';

    for (let i = 0; i < 6; i++) await pollTick();

    assert.strictEqual(_state.get().pending.length, 1, 'リクエストが消えた');
  });

  await test('地域で曲IDが差し替えられて再生されても、同じ曲として扱う(切り替え直さない)', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');
    player.relink['spotify:track:A1'] = 'spotify:track:A1jp';
    _state.addPending(req('A1', 'taro', 'c1'));
    _state.addPending(req('B1', 'hana', 'c2'));

    await simulate(player, { seconds: 60 * 8 });

    assert.strictEqual(corrections(player), 0, '曲の切り替え直しが発生した');
    assert.deepStrictEqual(names(player.playLog).slice(1, 3), ['A1', 'B1']);
    assert.strictEqual(room.history.filter((h) => h.name === 'A1').length, 1);
  });

  await test('Spotifyへ送っている最中の曲は取り消せない(送信と取り消しがぶつからない)', async () => {
    const player = createFakePlayer();
    installFakeFetch(player);
    player.play('spotify:track:start');
    player.postDelayMs = 200;
    _state.addPending(req('A1', 'taro', 'c1'));

    const polling = pollTick();
    await new Promise((r) => setTimeout(r, 50)); // 送信の途中
    const res = await room.handle({ method: 'DELETE', path: '/api/queue/id-A1', query: { clientId: 'c1' }, body: {}, origin: 'x', code: '' });
    await polling;

    assert.strictEqual(res.status, 409);
    assert.strictEqual(player.queue[0].uri, 'spotify:track:A1');
    assert.strictEqual(room.queuedTrack.id, 'id-A1');
  });

  console.log('パーティーの再現(ランダムな操作を長時間続ける)');

  // 再現できるように種(seed)付きの乱数を使う
  const rng = (seed) => () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  for (const seed of [1, 2, 3, 4, 5]) {
    await test(`シード${seed}: 3人が2時間 追加・取り消し・並べ替え、ホストがスキップ・一時停止しても破綻しない`, async () => {
      const rand = rng(seed);
      const pick = (arr) => arr[Math.floor(rand() * arr.length)];
      const player = createFakePlayer();
      installFakeFetch(player);
      player.paddedQueue = true;
      player.defaultDurationMs = 30000; // 1曲30秒で早回し
      let clock = 1_000_000;
      room.now = () => clock;
      room.tokens.expires_at = clock + 100 * 3600e3;

      const fbUris = plUris('P', 8);
      _state.setFallback(fallbackOf(fbUris));
      // 半分はホストがSpotifyでそのプレイリストを流し始めた状態から
      if (seed % 2) player.playFromContext(fbUris, Math.floor(rand() * 8));
      else player.play('spotify:track:start');

      const users = [['taro', 'c1'], ['hana', 'c2'], ['ken', 'c3']];
      const added = new Map(); // uri -> user
      const removed = new Set();
      let seq = 0;
      let maxQueue = 0;

      for (let tick = 0; tick < 2400; tick++) {
        await pollTick();
        maxQueue = Math.max(maxQueue, player.queue.length);
        const r = rand();
        const [user, cid] = pick(users);
        if (r < 0.12) {
          const uri = `spotify:track:R${++seq}`;
          added.set(uri, user);
          await room.handle({ method: 'POST', path: '/api/queue', query: {}, body: { uri, name: 'R' + seq, user, clientId: cid }, origin: 'x', code: '' });
        } else if (r < 0.16) {
          const mine = room.pending.filter((t) => t.clientId === cid && !(room.queuedTrack && room.queuedTrack.id === t.id));
          if (mine.length) {
            const t = pick(mine);
            const res = await room.handle({ method: 'DELETE', path: '/api/queue/' + t.id, query: {}, body: { clientId: cid }, origin: 'x', code: '' });
            if (res.status === 200) removed.add(t.uri);
          }
        } else if (r < 0.22) {
          const mine = room.pending.filter((t) => t.clientId === cid);
          if (mine.length) {
            const t = pick(mine);
            await room.handle({ method: 'POST', path: `/api/queue/${t.id}/move`, query: {}, body: { clientId: cid, dir: pick(['up', 'down']) }, origin: 'x', code: '' });
          }
        } else if (r < 0.26) {
          await global.fetch('https://api.spotify.com/v1/me/player/next', { method: 'POST' }); // ホストがスキップ
        } else if (r < 0.28) {
          player.isPlaying = !player.isPlaying; // 一時停止・再開
        }
        player.advance(3000);
        clock += 3000;
      }
      // 最後に再開して、残りのリクエストを流し切る
      player.isPlaying = true;
      if (!player.current || player.progressMs >= player.current.duration_ms) player.play('spotify:track:resume');
      for (let tick = 0; tick < 2000 && room.pending.length; tick++) {
        await pollTick();
        maxQueue = Math.max(maxQueue, player.queue.length);
        player.advance(3000);
        clock += 3000;
      }

      const log = player.playLog;
      assert.ok(maxQueue <= 1, 'Spotifyのキューに曲が溜まった: 最大' + maxQueue + '曲');
      assertNoDuplicateQueueing(player);
      assert.strictEqual(room.pollErr, null, 'エラー表示: ' + room.pollErr);
      assert.strictEqual(room.pending.length, 0, 'リクエストが流れ切らなかった: ' + room.pending.length + '曲');
      for (const [uri] of added) {
        const n = log.filter((u) => u === uri).length;
        if (removed.has(uri)) assert.strictEqual(n, 0, '取り消した曲が流れた: ' + uri);
        else assert.strictEqual(n, 1, `リクエスト ${uri} が${n}回流れた`);
      }
      // プレイリストの曲は順番通り(飛ばし・巻き戻しなし)
      const plIdx = log.filter((u) => /:P\d+$/.test(u)).map((u) => Number(u.split(':P')[1]) - 1);
      for (let i = 1; i < plIdx.length; i++) {
        assert.strictEqual(plIdx[i], (plIdx[i - 1] + 1) % 8, `プレイリストの順番が飛んだ: ${plIdx.slice(Math.max(0, i - 3), i + 2).map((x) => 'P' + (x + 1)).join(',')}`);
      }
      console.log(`     (リクエスト${added.size}曲・取り消し${removed.size}曲・再生${log.length}曲・切り替え直し${corrections(player)}回)`);
    });
  }

  console.log(failures === 0 ? '\nすべて成功' : `\n${failures}件失敗`);
  process.exit(failures === 0 ? 0 : 1);
})();
