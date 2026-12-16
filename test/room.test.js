'use strict';

/**
 * 共通ロジック(core/room.js)の、保存・復元と合言葉まわりのテスト。
 * クラウド版は処理の合間に状態がメモリから消えることがあるので、
 * 保存→復元で状態が失われないことが特に重要。
 *
 *   node test/room.test.js
 */

const assert = require('assert');
const { JamRoom } = require('../core/room.js');

const quietLog = { log() {}, warn() {}, error() {} };
const newRoom = (opts = {}) => new JamRoom({ clientId: 'id', clientSecret: 'secret', log: quietLog, ...opts });

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log('  ✅ ' + name);
  } catch (e) {
    failures++;
    console.log('  ❌ ' + name + '\n     ' + (e.message || e));
  }
}

const req = (overrides) => ({ method: 'GET', path: '/api/state', query: {}, body: {}, origin: 'https://example.test', code: '', ...overrides });

(async () => {
  console.log('保存と復元');

  await test('リクエスト待ち・投入済み・履歴・プレイリストが復元される', async () => {
    const a = newRoom();
    a.tokens = { access_token: 'x', refresh_token: 'r', expires_at: 1 };
    a.guests = { c1: { access_token: 'g', name: 'taro', id: 'u1' } };
    await a.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A', name: 'A', user: 'taro', clientId: 'c1' } }));
    a.queuedTrack = { id: 'q', uri: 'spotify:track:Q', addedBy: 'hana', source: 'request' };
    a.lastPlayedBy = 'hana';
    a.userLastPlayedAt = { hana: 123 };
    a.history = [{ uri: 'spotify:track:H', name: 'H' }];
    a.fallback = { id: 'pl', name: 'PL', image: null, tracks: [{ uri: 'spotify:track:P' }], pointer: 0 };

    // JSONとして保存できる形であること(クラウド版の保存はこれ)
    const saved = JSON.parse(JSON.stringify(a.snapshot()));
    const b = newRoom();
    b.restore(saved);

    assert.deepStrictEqual(b.tokens, a.tokens);
    assert.deepStrictEqual(b.guests, a.guests);
    assert.strictEqual(b.pending.length, 1);
    assert.strictEqual(b.pending[0].name, 'A');
    assert.strictEqual(b.queuedTrack.id, 'q');
    assert.strictEqual(b.lastPlayedBy, 'hana');
    assert.deepStrictEqual(b.userLastPlayedAt, { hana: 123 });
    assert.strictEqual(b.history[0].name, 'H');
    assert.strictEqual(b.fallback.tracks.length, 1);
    assert.strictEqual(b.pendingPlaylistRestore, null, '曲一覧があるのに読み直そうとしている');
  });

  await test('PC版の旧形式(曲一覧なし)からはプレイリストを読み直す予約になる', async () => {
    const r = newRoom();
    r.restore({
      tokens: { access_token: 'x', refresh_token: 'r', expires_at: 1 },
      guests: {},
      settings: { fallbackPlaylistId: 'PLID', fallbackPointer: 4 },
    });
    assert.strictEqual(r.tokens.refresh_token, 'r');
    assert.deepStrictEqual(r.pendingPlaylistRestore, { id: 'PLID', pointer: 4 });
    assert.strictEqual(r.fallback, null);
  });

  await test('状態を変える操作をすると「保存が必要」の印が付く', async () => {
    const r = newRoom();
    r.dirty = false;
    await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A', name: 'A', user: 'u', clientId: 'c' } }));
    assert.strictEqual(r.dirty, true);
  });

  await test('ログイン手続き中の情報は保存され、期限切れは捨てられる', async () => {
    let now = 1_000_000;
    const r = newRoom({ now: () => now });
    const res = await r.handle(req({ path: '/login', query: {} }));
    assert.strictEqual(res.status, 302);
    const state = new URL(res.redirect).searchParams.get('state');
    assert.ok(r.snapshot().oauthStates[state], 'stateが保存されていない');
    assert.strictEqual(
      new URL(res.redirect).searchParams.get('redirect_uri'),
      'https://example.test/callback',
      'Redirect URIがアクセス元から決まっていない'
    );
    now += 11 * 60 * 1000;
    assert.strictEqual(r.snapshot().oauthStates[state], undefined, '期限切れのstateが残っている');
  });

  console.log('合言葉');

  await test('合言葉が未設定なら誰でも使える', async () => {
    const r = newRoom();
    const res = await r.handle(req());
    assert.strictEqual(res.status, 200);
  });

  await test('合言葉が設定されていると、無し・間違いは401で弾かれる', async () => {
    const r = newRoom({ accessCode: 'banana' });
    assert.strictEqual((await r.handle(req())).status, 401);
    assert.strictEqual((await r.handle(req({ code: 'apple' }))).status, 401);
    assert.strictEqual((await r.handle(req({ code: 'banana' }))).status, 200);
    const res = await r.handle(req({ code: '' }));
    assert.strictEqual(res.json.needCode, true, '画面が合言葉入力を出すための印が無い');
  });

  await test('合言葉が違うと曲の追加もログインもできない', async () => {
    const r = newRoom({ accessCode: 'banana' });
    const add = await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A', user: 'u', clientId: 'c' } }));
    assert.strictEqual(add.status, 401);
    assert.strictEqual(r.pending.length, 0);
    const login = await r.handle(req({ path: '/login' }));
    assert.strictEqual(login.status, 401);
  });

  await test('Spotifyからの戻り(/callback)は合言葉なしで通る(stateで確認する)', async () => {
    const r = newRoom({ accessCode: 'banana' });
    const res = await r.handle(req({ path: '/callback', query: { state: 'unknown', code: 'x' } }));
    // stateが不明なので失敗するが、合言葉で弾かれた(401)のではないこと
    assert.strictEqual(res.status, 500);
    assert.ok(/有効期限/.test(res.html));
  });

  console.log('「次に再生」の表示');

  const mk = (n, u, i) => ({ id: n, uri: 'spotify:track:' + n, name: n, addedBy: u, clientId: u, addedAt: i });
  const label = (list) => list.map((t) => t.name + (t.queued ? '(投入済み)' : '')).join(',');

  await test('投入済みのリクエストは、他の人の曲より先に「投入済み」で表示される', async () => {
    const r = newRoom();
    r.pending = [mk('A1', 'taro', 1), mk('B1', 'hana', 2), mk('A2', 'taro', 3)];
    r.queuedTrack = { ...r.pending[0], source: 'request' };
    assert.strictEqual(label(r.computePreview()), 'A1(投入済み),B1,A2');
  });

  await test('投入済みのプレイリストの曲も、消えずに先頭に「投入済み」で表示される', async () => {
    const r = newRoom();
    r.pending = [mk('A1', 'taro', 1)];
    r.queuedTrack = { id: 'pl-x', uri: 'spotify:track:P1', name: 'P1', source: 'playlist', addedBy: null };
    r.fallback = {
      id: 'pl', name: 'PL', image: null, pointer: 1,
      tracks: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8'].map((n) => ({ uri: 'spotify:track:' + n, name: n })),
    };
    // プレイリストの曲は投入済みを含めて6曲まで
    assert.strictEqual(label(r.computePreview()), 'P1(投入済み),A1,P2,P3,P4,P5,P6');
  });

  console.log('Spotifyの応答');

  await test('操作系API(キュー追加など)がJSONでない文字列を返してもエラーにしない', async () => {
    const calls = [];
    const r = newRoom({
      fetch: async (url, opts = {}) => {
        calls.push((opts.method || 'GET') + ' ' + url);
        return new Response('yc2goXWrtwQ', { status: 200 });
      },
    });
    r.tokens = { access_token: 'x', refresh_token: 'r', expires_at: Date.now() + 3600e3 };
    assert.strictEqual(await r.api('/me/player/queue?uri=spotify%3Atrack%3AA', { method: 'POST' }), null);
    assert.strictEqual(await r.api('/me/player/next', { method: 'POST' }), null);
    assert.strictEqual(await r.api('/me/player/play', { method: 'PUT', body: '{}' }), null);
    // 取得系(GET)で壊れた応答が来た場合は、分かりやすいエラーにする
    await assert.rejects(r.api('/me/player'), /想定外の応答/);
    assert.strictEqual(calls.length, 4);
  });

  console.log('入力チェック');

  await test('Spotifyの曲以外のURIはリクエストできない', async () => {
    const r = newRoom();
    const res = await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'javascript:alert(1)', user: 'u', clientId: 'c' } }));
    assert.strictEqual(res.status, 400);
    assert.strictEqual(r.pending.length, 0);
  });

  console.log(failures === 0 ? '\nすべて成功' : `\n${failures}件失敗`);
  process.exit(failures === 0 ? 0 : 1);
})();
