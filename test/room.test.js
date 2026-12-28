'use strict';

/**
 * 共通ロジック(core/room.js)の、保存・復元と合言葉まわりのテスト。
 * クラウド版は処理の合間に状態がメモリから消えることがあるので、
 * 保存→復元で状態が失われないことが特に重要。
 *
 *   node test/room.test.js
 */

const assert = require('assert');
const { JamRoom, ownerKey, safeImageUrl } = require('../core/room.js');
const fs = require('fs');
const path = require('path');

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

  console.log('お気に入りに追加');

  const libRoom = (handler) => {
    const calls = [];
    const r = newRoom({
      fetch: async (url, opts = {}) => {
        const u = new URL(url);
        const call = `${opts.method || 'GET'} ${u.pathname.replace(/^\/v1/, '')}${u.search}`;
        calls.push(call);
        return handler(call);
      },
    });
    return { r, calls };
  };
  const ok = (body) => new Response(body === undefined ? null : JSON.stringify(body), { status: 200 });
  const err = (status, message) => new Response(JSON.stringify({ error: { status, message } }), { status });
  const guestTok = (scope) => ({ access_token: 'g', refresh_token: 'r', expires_at: Date.now() + 3600e3, name: 'g', id: 'u', scope });

  await test('連携していない人には「連携が必要」と返す', async () => {
    const { r } = libRoom(() => ok());
    const res = await r.handle(req({ method: 'POST', path: '/api/my/save', body: { clientId: 'g1', uri: 'spotify:track:A' } }));
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.json.needConnect, true);
  });

  await test('新しいAPI(PUT /me/library?uris=)でお気に入りに追加する', async () => {
    const { r, calls } = libRoom(() => ok());
    r.guests.g1 = guestTok('user-library-read user-library-modify');
    const res = await r.handle(req({ method: 'POST', path: '/api/my/save', body: { clientId: 'g1', uri: 'spotify:track:A' } }));
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.deepStrictEqual(calls, ['PUT /me/library?uris=spotify%3Atrack%3AA']);
  });

  await test('新しいAPIが無ければ旧API(PUT /me/tracks)を使う', async () => {
    const { r, calls } = libRoom((c) => (c.startsWith('PUT /me/library') ? err(404, 'Not found') : ok()));
    r.guests.g1 = guestTok('user-library-modify');
    const res = await r.handle(req({ method: 'POST', path: '/api/my/save', body: { clientId: 'g1', uri: 'spotify:track:A' } }));
    assert.strictEqual(res.status, 200);
    assert.strictEqual(calls[1], 'PUT /me/tracks?ids=A');
  });

  await test('追加の許可が無い連携(古い連携)では、連携し直しを案内する', async () => {
    const { r, calls } = libRoom(() => ok());
    r.guests.g1 = guestTok('user-library-read playlist-read-private');
    const res = await r.handle(req({ method: 'POST', path: '/api/my/save', body: { clientId: 'g1', uri: 'spotify:track:A' } }));
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.json.needReconnect, true);
    assert.strictEqual(calls.length, 0, '許可が無いのにSpotifyを呼んだ');

    // 許可の有無が記録されていない昔の連携は、試してみて断られたら案内する
    const b = libRoom(() => err(403, 'Insufficient client scope'));
    b.r.guests.g1 = guestTok(undefined);
    const res2 = await b.r.handle(req({ method: 'POST', path: '/api/my/save', body: { clientId: 'g1', uri: 'spotify:track:A' } }));
    assert.strictEqual(res2.status, 403);
    assert.strictEqual(res2.json.needReconnect, true);
  });

  await test('お気に入りに入っているかをまとめて確認できる', async () => {
    const { r, calls } = libRoom(() => ok([true, false]));
    r.guests.g1 = guestTok('user-library-read user-library-modify');
    const res = await r.handle(req({ path: '/api/my/saved', query: { clientId: 'g1', uris: 'spotify:track:A,spotify:track:B,javascript:x' } }));
    assert.deepStrictEqual(res.json.saved, { 'spotify:track:A': true, 'spotify:track:B': false });
    assert.strictEqual(calls[0], 'GET /me/library/contains?uris=spotify%3Atrack%3AA,spotify%3Atrack%3AB');
  });

  console.log('安全性');

  await test('画面に配る状態に、端末の秘密のIDが含まれない', async () => {
    const r = newRoom();
    const secret = 'secret-client-id-12345';
    await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A', name: 'A', user: 'taro', clientId: secret } }));
    await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:B', name: 'B', user: 'taro', clientId: secret } }));
    r.queuedTrack = { ...r.pending[0], source: 'request' };
    r.history = [{ ...r.pending[0], playedAt: 1 }];
    const text = JSON.stringify(r.stateJson());
    assert.ok(!text.includes(secret), '秘密のIDが漏れている');
    assert.strictEqual(r.stateJson().pending[0].owner, ownerKey(secret));
  });

  await test('「自分の曲」の印の計算が画面側(app.js)とサーバー側で一致する', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const m = src.match(/function ownerKey\(id\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'app.js に ownerKey が無い');
    const clientOwnerKey = new Function(m[0] + '; return ownerKey;')();
    for (const id of ['abc', '0123456789abcdef0123456789abcdef', 'ゲスト']) {
      assert.strictEqual(clientOwnerKey(id), ownerKey(id));
    }
  });

  await test('リクエストの画像URLはSpotifyの画像だけ受け付ける(仕込みのある値は捨てる)', async () => {
    assert.strictEqual(safeImageUrl('https://i.scdn.co/image/abc'), 'https://i.scdn.co/image/abc');
    assert.strictEqual(safeImageUrl('https://image-cdn-ak.spotifycdn.com/image/abc'), 'https://image-cdn-ak.spotifycdn.com/image/abc');
    assert.strictEqual(safeImageUrl('http://i.scdn.co/image/abc'), null);
    assert.strictEqual(safeImageUrl('https://evil.example/x.png'), null);
    assert.strictEqual(safeImageUrl('https://scdn.co.evil.example/x.png'), null);
    assert.strictEqual(safeImageUrl('x" onerror="alert(1)'), null);
    const r = newRoom();
    await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A', name: 'A', user: 'u', clientId: 'c', image: 'x" onerror="alert(1)' } }));
    assert.strictEqual(r.pending[0].image, null);
  });

  await test('1人30曲・全体200曲を超えるリクエストは断る', async () => {
    const r = newRoom();
    const add = (i, cid) => r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:T' + i, name: 'T', user: 'u' + cid, clientId: cid } }));
    for (let i = 0; i < 30; i++) assert.strictEqual((await add(i, 'c1')).status, 200);
    assert.strictEqual((await add(99, 'c1')).status, 429);
    assert.strictEqual((await add(100, 'c2')).status, 200, '他の人は追加できる');
  });

  console.log('入力チェック');

  await test('Spotifyの曲以外のURIはリクエストできない', async () => {
    const r = newRoom();
    const res = await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'javascript:alert(1)', user: 'u', clientId: 'c' } }));
    assert.strictEqual(res.status, 400);
    assert.strictEqual(r.pending.length, 0);
  });

  await test('ローカルファイルのURIは形式と付随情報をチェックする', async () => {
    const r = newRoom();
    r.hostProfile = { id: 'host' };
    r.guests.h = { access_token: 'x', refresh_token: 'x', expires_at: Date.now() + 3600e3, id: 'host', name: 'H' };
    const base = { user: 'ホスト', clientId: 'h', contextUri: 'spotify:playlist:abc', pos: 0 };
    let res = await r.handle(req({ method: 'POST', path: '/api/queue', body: { ...base, uri: 'spotify:local:a b:c' } }));
    assert.strictEqual(res.status, 400, '空白入りのURIを受け付けた');
    res = await r.handle(req({ method: 'POST', path: '/api/queue', body: { ...base, uri: 'spotify:local:A:B:C:1', pos: 1.5 } }));
    assert.strictEqual(res.status, 400, '整数でない位置を受け付けた');
    res = await r.handle(req({ method: 'POST', path: '/api/queue', body: { ...base, uri: 'spotify:local:A:B:C:1' } }));
    assert.strictEqual(res.status, 200);
    const st = r.stateJson();
    assert.strictEqual(st.pending[0].local, true);
    assert.strictEqual(st.pending[0].trackId, null);
  });

  console.log('プレイリスト一覧');

  await test('自分のプレイリストだけ返し、隠した件数と次のページ位置を返す(変な offset は0扱い)', async () => {
    const { r, calls } = libRoom(() =>
      ok({
        items: [
          { id: 'A', name: 'mine', owner: { id: 'u' }, images: [] },
          { id: 'B', name: 'followed', owner: { id: 'other' }, images: [] },
          null,
          { id: 'C', name: 'collab', owner: { id: 'other' }, collaborative: true, images: [] },
        ],
        next: 'more',
      })
    );
    r.guests.g1 = guestTok('playlist-read-private');
    const res = await r.handle(req({ path: '/api/my/playlists', query: { clientId: 'g1', offset: 'abc' } }));
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.deepStrictEqual(res.json.playlists.map((p) => p.id), ['A', 'C']);
    assert.strictEqual(res.json.hidden, 1);
    assert.strictEqual(res.json.nextOffset, 4);
    assert.ok(calls[0].includes('offset=0'), calls[0]);
  });

  console.log('名前');

  await test('名前の登録は保存され、再起動後も別の人は同じ名前を使えない', async () => {
    const a = newRoom();
    let res = await a.handle(req({ method: 'POST', path: '/api/name', body: { name: 'たろう', clientId: 'c1' } }));
    assert.strictEqual(res.status, 200);
    assert.ok(a.dirty);
    const b = newRoom();
    b.restore(JSON.parse(JSON.stringify(a.snapshot())));
    res = await b.handle(req({ method: 'POST', path: '/api/name', body: { name: 'たろう', clientId: 'c2' } }));
    assert.strictEqual(res.status, 409);
    assert.ok(!JSON.stringify(b.snapshot().members).includes('c1'), '名前の登録に端末の秘密のIDがそのまま保存されている');
  });

  await test('画面に配る状態には、交代の判定用の情報(端末の印)を出さない', async () => {
    const r = newRoom();
    await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A', name: 'A', user: 'u', clientId: 'secret-client' } }));
    const s = JSON.stringify(r.stateJson());
    assert.ok(!s.includes('secret-client'));
    assert.ok(!('lastPlayedBy' in r.stateJson()));
  });

  await test('Dashboardに未登録の友だちが連携しようとしたら、やることが分かる日本語の画面を出す', async () => {
    const fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/api/token')) {
        return new Response(JSON.stringify({ access_token: 'g', refresh_token: 'gr', expires_in: 3600, scope: '' }), { status: 200 });
      }
      if (u.endsWith('/v1/me')) {
        return new Response(
          JSON.stringify({ error: { status: 403, message: 'The user is not registered for this application. Please check your settings on https://developer.spotify.com/dashboard.' } }),
          { status: 403 }
        );
      }
      return new Response('{}', { status: 404 });
    };
    const r = newRoom({ fetch });
    const login = await r.handle(req({ path: '/login', query: { role: 'guest', clientId: 'friend' } }));
    const state = new URL(login.redirect).searchParams.get('state');
    const res = await r.handle(req({ path: '/callback', query: { code: 'X', state } }));
    assert.strictEqual(res.status, 403);
    assert.ok(res.html.includes('まだ登録されていません'), res.html);
    assert.ok(res.html.includes('メールアドレス'));
    assert.ok(!res.html.includes('Spotify API 403'), '英語の生のエラーが出ている');
    assert.strictEqual(r.authError, null, '友だちの失敗がホストのエラーとして残った');
    assert.ok(!r.guests.friend);
  });

  console.log('ホスト画面(参加者・登録のお願い)');

  // 偽のSpotify: ログインに使ったコードごとに別のアカウントになる
  const accounts = { HOSTCODE: { id: 'host-id', display_name: 'ホスト' }, TARO: { id: 'taro-id', display_name: 'Taro' }, EVIL: { id: 'evil-id', display_name: 'Evil' } };
  const fakeSpotify = () => {
    let lastCode = null;
    const tokenOf = {};
    return async (url, opts = {}) => {
      const u = String(url);
      if (u.endsWith('/api/token')) {
        const code = new URLSearchParams(opts.body).get('code');
        lastCode = code;
        tokenOf['tok-' + code] = code;
        return new Response(JSON.stringify({ access_token: 'tok-' + code, refresh_token: 'r-' + code, expires_in: 3600, scope: 'user-library-modify' }), { status: 200 });
      }
      if (u.endsWith('/v1/me')) {
        const tok = String((opts.headers || {}).Authorization || '').replace('Bearer ', '');
        return new Response(JSON.stringify(accounts[tokenOf[tok] || lastCode]), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
  };
  const loginAs = async (r, code, query) => {
    const login = await r.handle(req({ path: '/login', query }));
    const state = new URL(login.redirect).searchParams.get('state');
    return r.handle(req({ path: '/callback', query: { code, state } }));
  };

  await test('参加者一覧: 名前・Spotify連携・リクエスト数・今開いているかが分かる', async () => {
    let now = 1_000_000;
    const r = newRoom({ fetch: fakeSpotify(), now: () => now });
    await loginAs(r, 'HOSTCODE', { clientId: 'host-phone' });
    await loginAs(r, 'TARO', { role: 'guest', clientId: 'taro-phone' });
    await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A', name: 'A', user: 'たろう', clientId: 'taro-phone' } }));
    await r.handle(req({ method: 'POST', path: '/api/name', body: { name: 'はな', clientId: 'hana-phone' } }));
    r.streamOpened('taro-phone');
    now += 5 * 60 * 1000; // 5分後: はなは画面を閉じた(アクセスなし)、たろうはライブ配信がつながったまま
    const res = await r.handle(req({ path: '/api/host/members', query: { clientId: 'host-phone' } }));
    const list = res.json.members;
    const taro = list.find((m) => m.name === 'たろう');
    const hana = list.find((m) => m.name === 'はな');
    assert.ok(taro && taro.online && taro.spotify === 'Taro' && taro.pending === 1, JSON.stringify(taro));
    assert.ok(hana && !hana.online && !hana.spotify, JSON.stringify(hana));
    const firstOffline = list.findIndex((m) => !m.online);
    assert.ok(firstOffline > 0 && list.slice(firstOffline).every((m) => !m.online), '今開いている人が上に来ていない');
    assert.ok(list.find((m) => m.key === ownerKey('host-phone')).host, 'ホストの端末に印がない');
    assert.ok(!JSON.stringify(res.json).includes('taro-phone'), '端末の秘密のIDが漏れている');
    assert.ok(!JSON.stringify(res.json).includes('taro-id'), 'SpotifyのユーザーIDが漏れている');
    r.streamClosed('taro-phone');
    const after = (await r.handle(req({ path: '/api/host/members', query: { clientId: 'host-phone' } }))).json.members;
    assert.ok(!after.find((m) => m.name === 'たろう').online, '画面を閉じても「開いている」のまま');
  });

  await test('登録のお願い: メールアドレスはホストの端末にだけ見え、連携できたら消える', async () => {
    const r = newRoom({ fetch: fakeSpotify() });
    await loginAs(r, 'HOSTCODE', { clientId: 'host-phone' });
    let res = await r.handle(req({ method: 'POST', path: '/api/register-request', body: { clientId: 'taro-phone', email: 'あいう' } }));
    assert.strictEqual(res.status, 400);
    res = await r.handle(req({ method: 'POST', path: '/api/register-request', body: { clientId: 'taro-phone', email: ' taro@example.com ', name: 'たろう' } }));
    assert.strictEqual(res.status, 200);
    const me = await r.handle(req({ path: '/api/me', query: { clientId: 'taro-phone' } }));
    assert.strictEqual(me.json.regRequested, true);

    const forHost = (await r.handle(req({ path: '/api/host/members', query: { clientId: 'host-phone' } }))).json;
    assert.strictEqual(forHost.isHostDevice, true);
    assert.strictEqual(forHost.requests[0].email, 'taro@example.com');
    assert.strictEqual(forHost.requests[0].name, 'たろう');
    const forOther = (await r.handle(req({ path: '/api/host/members', query: { clientId: 'hana-phone' } }))).json;
    assert.strictEqual(forOther.isHostDevice, false);
    assert.strictEqual(forOther.requests.length, 1);
    assert.ok(!JSON.stringify(forOther).includes('taro@example.com'), 'ホスト以外にメールアドレスが見えている');
    assert.strictEqual(JSON.stringify(r.stateJson()).includes('taro@example.com'), false, '全員に配る状態にメールアドレスが入っている');

    // ホスト以外は「登録した」を押せない
    res = await r.handle(req({ method: 'POST', path: '/api/host/register-done', body: { clientId: 'hana-phone', key: forHost.requests[0].key } }));
    assert.strictEqual(res.status, 403);

    // 保存→復元しても残る
    const b = newRoom({ fetch: fakeSpotify() });
    b.restore(JSON.parse(JSON.stringify(r.snapshot())));
    b.hostProfile = r.hostProfile;
    b.tokens = r.tokens;
    assert.strictEqual((await b.handle(req({ path: '/api/host/members', query: { clientId: 'host-phone' } }))).json.requests[0].email, 'taro@example.com');

    // 友だちが連携できたら、お願いは消える
    await loginAs(r, 'TARO', { role: 'guest', clientId: 'taro-phone' });
    assert.strictEqual((await r.handle(req({ path: '/api/host/members', query: { clientId: 'host-phone' } }))).json.requests.length, 0);
  });

  await test('ホストは「登録した」で消せる。連携を解除すると、ホストの端末の扱いも消える', async () => {
    const r = newRoom({ fetch: fakeSpotify() });
    await loginAs(r, 'HOSTCODE', { clientId: 'host-phone' });
    await r.handle(req({ method: 'POST', path: '/api/register-request', body: { clientId: 'taro-phone', email: 'taro@example.com' } }));
    const key = ownerKey('taro-phone');
    let res = await r.handle(req({ method: 'POST', path: '/api/host/register-done', body: { clientId: 'host-phone', key } }));
    assert.strictEqual(res.status, 200);
    assert.strictEqual(Object.keys(r.regRequests).length, 0);
    await r.handle(req({ method: 'POST', path: '/api/host/disconnect' }));
    assert.strictEqual(r.isHostDevice('host-phone'), false);
  });

  await test('「ホストとして確認」で別の人のアカウントでログインしても、ホストは差し替わらない', async () => {
    const r = newRoom({ fetch: fakeSpotify() });
    await loginAs(r, 'HOSTCODE', { clientId: 'host-pc' });
    const before = r.tokens.access_token;
    let res = await loginAs(r, 'EVIL', { verify: '1', clientId: 'evil-phone' });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(r.tokens.access_token, before, 'ホストのログイン情報が差し替わった');
    assert.strictEqual(r.isHostDevice('evil-phone'), false);
    // 本物のホストのアカウントなら、その端末がホストの端末になる
    res = await loginAs(r, 'HOSTCODE', { verify: '1', clientId: 'host-phone' });
    assert.strictEqual(res.status, 302);
    assert.strictEqual(r.isHostDevice('host-phone'), true);
    assert.strictEqual(r.isHostDevice('host-pc'), true);
  });

  await test('ゲストのログアウトで、その端末のSpotify連携だけが消える', async () => {
    const r = newRoom({ fetch: fakeSpotify() });
    await loginAs(r, 'TARO', { role: 'guest', clientId: 'taro-phone' });
    r.guests.other = { access_token: 'x', name: 'Other' };
    const res = await r.handle(req({ method: 'POST', path: '/api/me/disconnect', body: { clientId: 'taro-phone' } }));
    assert.strictEqual(res.status, 200);
    assert.strictEqual((await r.handle(req({ path: '/api/me', query: { clientId: 'taro-phone' } }))).json.connected, false);
    assert.ok(r.guests.other, '他の人の連携まで消えた');
    assert.ok(!r.snapshot().guests['taro-phone'], '保存にログイン情報が残っている');
  });

  console.log('ホスト用の合言葉');

  await test('ホスト用の合言葉を分けると、みんな用の合言葉ではホストの操作ができない', async () => {
    const r = newRoom({ fetch: fakeSpotify(), accessCode: 'MINNA', hostCode: 'HOSTPW' });
    r.tokens = { access_token: 'h', refresh_token: 'r', expires_at: Date.now() + 3600e3 };
    const as = (code, hostCode, o) => r.handle(req({ code, hostCode, ...o }));
    assert.strictEqual((await as('MINNA', '', {})).status, 200, 'みんな用の合言葉で普通の画面が使えない');
    for (const o of [
      { path: '/api/host/members' },
      { path: '/api/host/playlists' },
      { method: 'POST', path: '/api/host/disconnect' },
      { method: 'POST', path: '/api/host/kick', body: { key: 'x' } },
      { method: 'POST', path: '/api/playlist', body: { playlist: 'abc' } },
      { method: 'POST', path: '/api/skip' },
      { path: '/api/debug/playlist' },
    ]) {
      const res = await as('MINNA', '', o);
      assert.strictEqual(res.status, 403, o.path);
      assert.strictEqual(res.json.needHostCode, true, o.path);
    }
    assert.ok(r.tokens, 'みんな用の合言葉でホストの連携が解除された');
    // 間違ったホスト用の合言葉でも同じ
    assert.strictEqual((await as('MINNA', 'WRONG', { path: '/api/host/members' })).status, 403);
    // ホストのSpotifyログインもホスト用の合言葉が必要。友だちの連携はみんな用でできる
    const hostLogin = await as('MINNA', '', { path: '/login', query: { clientId: 'x' } });
    assert.strictEqual(hostLogin.status, 403);
    assert.ok(hostLogin.html.includes('ホスト用の合言葉'));
    assert.strictEqual((await as('MINNA', '', { path: '/login', query: { role: 'guest', clientId: 'x' } })).status, 302);
    // ホスト用の合言葉があれば使える。みんな用の画面にもそのまま使える
    assert.strictEqual((await as('MINNA', 'HOSTPW', { path: '/api/host/members' })).status, 200);
    assert.strictEqual((await as('', 'HOSTPW', { path: '/api/host/members' })).status, 200);
    assert.strictEqual((await as('HOSTPW', '', { path: '/api/state' })).status, 200);
    assert.strictEqual((await as('MINNA', 'HOSTPW', { path: '/login', query: { clientId: 'x' } })).status, 302);
    // どちらも違えば入れない
    assert.strictEqual((await as('WRONG', 'WRONG', {})).status, 401);
    assert.strictEqual((await as('', '', {})).status, 401);
  });

  await test('ホスト用の合言葉が未設定なら、今まで通りみんな用の合言葉でホスト画面が開ける', async () => {
    const r = newRoom({ fetch: fakeSpotify(), accessCode: 'MINNA' });
    const res = await r.handle(req({ code: 'MINNA', path: '/api/host/members', query: { clientId: 'x' } }));
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.hostCodeSet, false, '未設定の注意が出ない');
    assert.strictEqual(res.json.isHostDevice, false, 'ホストの端末でないのにメールアドレスが見える');
    assert.strictEqual((await r.handle(req({ code: '', hostCode: '', path: '/api/state' }))).status, 401, '空の合言葉で入れた');
    assert.strictEqual(r.accessLevel('', ''), null);
  });

  await test('ホスト用の合言葉が設定されていれば、それでメールアドレスが見え「登録した」も押せる', async () => {
    const r = newRoom({ fetch: fakeSpotify(), accessCode: 'MINNA', hostCode: 'HOSTPW' });
    await r.handle(req({ code: 'MINNA', method: 'POST', path: '/api/register-request', body: { clientId: 'taro-phone', email: 'taro@example.com' } }));
    const res = await r.handle(req({ hostCode: 'HOSTPW', path: '/api/host/members', query: { clientId: 'some-phone' } }));
    assert.strictEqual(res.json.hostCodeSet, true);
    assert.strictEqual(res.json.isHostDevice, true);
    assert.strictEqual(res.json.requests[0].email, 'taro@example.com');
    const done = await r.handle(req({ hostCode: 'HOSTPW', method: 'POST', path: '/api/host/register-done', body: { clientId: 'some-phone', key: ownerKey('taro-phone') } }));
    assert.strictEqual(done.status, 200);
  });

  console.log('ホスト画面からのログアウト');

  await test('ホスト画面から、その人のSpotify連携だけを解除できる(リクエストした曲は残る)', async () => {
    const r = newRoom({ fetch: fakeSpotify(), accessCode: 'MINNA', hostCode: 'HOSTPW' });
    const guestLogin = async (code, cid) => {
      const login = await r.handle(req({ code: 'MINNA', path: '/login', query: { role: 'guest', clientId: cid } }));
      const state = new URL(login.redirect).searchParams.get('state');
      return r.handle(req({ path: '/callback', query: { code, state } }));
    };
    await guestLogin('TARO', 'taro-phone');
    await guestLogin('EVIL', 'evil-phone');
    await r.handle(req({ code: 'MINNA', method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A', name: 'A', user: 'たろう', clientId: 'taro-phone' } }));
    const members = (await r.handle(req({ hostCode: 'HOSTPW', path: '/api/host/members', query: { clientId: 'host-phone' } }))).json.members;
    const taro = members.find((m) => m.spotify === 'Taro');
    assert.ok(taro, JSON.stringify(members));

    // みんな用の合言葉では解除できない
    let res = await r.handle(req({ code: 'MINNA', method: 'POST', path: '/api/host/kick', body: { clientId: 'evil-phone', key: taro.key } }));
    assert.strictEqual(res.status, 403);
    assert.ok(r.guests['taro-phone']);

    res = await r.handle(req({ hostCode: 'HOSTPW', method: 'POST', path: '/api/host/kick', body: { clientId: 'host-phone', key: taro.key } }));
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.ok(!r.guests['taro-phone'], 'たろうの連携が残っている');
    assert.ok(!r.snapshot().guests['taro-phone'], '保存にログイン情報が残っている');
    assert.ok(r.guests['evil-phone'], '他の人の連携まで消えた');
    assert.strictEqual((await r.handle(req({ code: 'MINNA', path: '/api/me', query: { clientId: 'taro-phone' } }))).json.connected, false);
    assert.strictEqual(r.pending.length, 1, 'リクエストした曲まで消えた');
    const after = (await r.handle(req({ hostCode: 'HOSTPW', path: '/api/host/members', query: { clientId: 'host-phone' } }))).json.members;
    assert.ok(!after.find((m) => m.key === taro.key).spotify, '一覧で連携中のまま');
    // もう連携していない人
    res = await r.handle(req({ hostCode: 'HOSTPW', method: 'POST', path: '/api/host/kick', body: { clientId: 'host-phone', key: taro.key } }));
    assert.strictEqual(res.status, 404);
    // 本人はまた連携し直せる
    await guestLogin('TARO', 'taro-phone');
    assert.ok(r.guests['taro-phone']);
  });

  await test('ホスト用の合言葉が未設定の間は、ホストとしてログインした端末からだけ解除できる', async () => {
    const r = newRoom({ fetch: fakeSpotify() });
    await loginAs(r, 'HOSTCODE', { clientId: 'host-phone' });
    await loginAs(r, 'TARO', { role: 'guest', clientId: 'taro-phone' });
    const key = ownerKey('taro-phone');
    let res = await r.handle(req({ method: 'POST', path: '/api/host/kick', body: { clientId: 'hana-phone', key } }));
    assert.strictEqual(res.status, 403);
    assert.ok(r.guests['taro-phone']);
    res = await r.handle(req({ method: 'POST', path: '/api/host/kick', body: { clientId: 'host-phone', key } }));
    assert.strictEqual(res.status, 200);
    assert.ok(!r.guests['taro-phone']);
  });

  await test('ホスト画面から、Spotify連携していない人も参加者一覧から消せる(名前を入れ直すまで戻れない)', async () => {
    let now = 1_000_000;
    const r = newRoom({ fetch: fakeSpotify(), accessCode: 'MINNA', hostCode: 'HOSTPW', now: () => now });
    const as = (o) => r.handle(req({ code: 'MINNA', ...o }));
    const host = (o) => r.handle(req({ hostCode: 'HOSTPW', ...o }));
    await as({ method: 'POST', path: '/api/name', body: { name: 'はな', clientId: 'hana-phone' } });
    await as({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A', name: 'A', user: 'はな', clientId: 'hana-phone' } });
    await as({ method: 'POST', path: '/api/register-request', body: { clientId: 'hana-phone', email: 'hana@example.com' } });
    r.streamOpened('hana-phone');
    const key = ownerKey('hana-phone');
    let list = (await host({ path: '/api/host/members', query: { clientId: 'host-phone' } })).json.members;
    assert.ok(list.find((m) => m.key === key && !m.spotify), 'はなが一覧に無い');

    // みんな用の合言葉では消せない
    let res = await as({ method: 'POST', path: '/api/host/remove', body: { clientId: 'x', key } });
    assert.strictEqual(res.status, 403);

    res = await host({ method: 'POST', path: '/api/host/remove', body: { clientId: 'host-phone', key } });
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(res.json.removedSongs, 0);
    const body = await host({ path: '/api/host/members', query: { clientId: 'host-phone' } });
    assert.ok(!body.json.members.find((m) => m.key === key), '画面を開いたままでも、一覧から消えていない');
    assert.strictEqual(body.json.requests.length, 0, '登録のお願いが残っている');
    assert.strictEqual(r.pending.length, 1, '「曲は残す」なのに曲が消えた');
    // 本人の画面に知らせる印(公開してよい端末の印だけ)
    assert.ok(r.stateJson().removed.includes(key));
    assert.ok(!JSON.stringify(r.stateJson()).includes('hana-phone'));
    assert.strictEqual((await as({ path: '/api/me', query: { clientId: 'hana-phone' } })).json.removed, true);

    // 画面を開き直したときの自動の登録し直し・曲の追加・Spotify連携・登録のお願いでは戻れない
    res = await as({ method: 'POST', path: '/api/name', body: { name: 'はな', clientId: 'hana-phone' } });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.json.removed, true);
    res = await as({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:B', name: 'B', user: 'はな', clientId: 'hana-phone' } });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.json.removed, true);
    res = await as({ path: '/login', query: { role: 'guest', clientId: 'hana-phone' } });
    assert.strictEqual(res.status, 403);
    res = await as({ method: 'POST', path: '/api/register-request', body: { clientId: 'hana-phone', email: 'hana@example.com' } });
    assert.strictEqual(res.status, 403);
    assert.ok(!(await host({ path: '/api/host/members', query: { clientId: 'host-phone' } })).json.members.find((m) => m.key === key));

    // 保存→復元しても消えたまま
    const b = newRoom({ fetch: fakeSpotify(), accessCode: 'MINNA', hostCode: 'HOSTPW', now: () => now });
    b.restore(JSON.parse(JSON.stringify(r.snapshot())));
    assert.strictEqual(b.isRemoved('hana-phone'), true);

    // 本人が名前を入れ直せば戻れる(同じ名前でも別の名前でも)
    now += 1000;
    res = await as({ method: 'POST', path: '/api/name', body: { name: 'はなこ', clientId: 'hana-phone', rejoin: true } });
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.ok(!r.stateJson().removed.includes(key));
    list = (await host({ path: '/api/host/members', query: { clientId: 'host-phone' } })).json.members;
    assert.ok(list.find((m) => m.key === key && m.name === 'はなこ' && m.online), JSON.stringify(list));
    assert.strictEqual(r.pending[0].addedBy, 'はなこ');
    res = await as({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:B', name: 'B', user: 'はなこ', clientId: 'hana-phone' } });
    assert.strictEqual(res.status, 200);
  });

  await test('消すときに「曲も消す」を選ぶと、まだ流れていない曲だけ消える(Spotifyに送り済みの1曲は残る)', async () => {
    const r = newRoom({ fetch: fakeSpotify(), hostCode: 'HOSTPW' });
    const add = (n, cid, user) => r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:' + n, name: n, user, clientId: cid } }));
    await add('A1', 'ken-phone', 'けん');
    await add('A2', 'ken-phone', 'けん');
    await add('A3', 'ken-phone', 'けん');
    await add('B1', 'hana-phone', 'はな');
    r.queuedTrack = r.pending[0];
    const res = await r.handle(req({ hostCode: 'HOSTPW', method: 'POST', path: '/api/host/remove', body: { clientId: 'host-phone', key: ownerKey('ken-phone'), songs: true } }));
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(res.json.removedSongs, 2);
    assert.deepStrictEqual(r.pending.map((t) => t.name), ['A1', 'B1']);
    // 名前が空いたので、他の人が使える
    const taken = await r.handle(req({ method: 'POST', path: '/api/name', body: { name: 'けん', clientId: 'other-phone' } }));
    assert.strictEqual(taken.status, 409, 'Spotifyに送り済みの曲に名前が残っている間は使えない');
  });

  await test('自分自身とホストの端末は消せない。合言葉が未設定なら、ホストの端末からだけ消せる', async () => {
    const r = newRoom({ fetch: fakeSpotify() });
    await loginAs(r, 'HOSTCODE', { clientId: 'host-phone' });
    await r.handle(req({ method: 'POST', path: '/api/name', body: { name: 'はな', clientId: 'hana-phone' } }));
    const rm = (viewer, key) => r.handle(req({ method: 'POST', path: '/api/host/remove', body: { clientId: viewer, key } }));
    assert.strictEqual((await rm('hana-phone', ownerKey('hana-phone'))).status, 403, 'ホストの端末でないのに消せた');
    assert.strictEqual((await rm('host-phone', ownerKey('host-phone'))).status, 400);
    assert.strictEqual((await rm('host-phone', 'x"><img')).status, 400);
    const r2 = newRoom({ fetch: fakeSpotify(), hostCode: 'HOSTPW' });
    r2.hostDevices.push({ key: ownerKey('host-phone2'), hostId: 'host-id' });
    const res = await r2.handle(req({ hostCode: 'HOSTPW', method: 'POST', path: '/api/host/remove', body: { clientId: 'someone', key: ownerKey('host-phone2') } }));
    assert.strictEqual(res.status, 400, 'ホストの端末を消せた');
    assert.strictEqual((await rm('host-phone', ownerKey('hana-phone'))).status, 200);
  });

  console.log('Spotifyのアクセス制限(長い待ち時間)');

  const plItemsShort = () => [
    { track: { id: 'X1', uri: 'spotify:track:X1', name: 'X1', artists: [{ name: 'a' }], duration_ms: 1000 } },
    { track: { id: 'X2', uri: 'spotify:track:X2', name: 'X2', artists: [{ name: 'a' }], duration_ms: 1000 } },
  ];
  const limitRoom = (respond) => {
    let clock = 1_000_000;
    const calls = [];
    const r = newRoom({
      now: () => clock,
      fetch: async (url, opts = {}) => {
        const u = new URL(url);
        calls.push(`${opts.method || 'GET'} ${u.pathname.replace(/^\/v1/, '')}${u.search}`);
        return respond(calls[calls.length - 1]);
      },
    });
    r.tokens = { access_token: 'h', refresh_token: 'r', expires_at: clock + 365 * 24 * 3600e3 };
    return { r, calls, tick: (ms) => (clock += ms) };
  };
  const tooMany = (retryAfter, body = '') =>
    new Response(body, { status: 429, headers: retryAfter == null ? {} : { 'Retry-After': String(retryAfter) } });

  await test('Spotifyが何時間も待てと言ったら、10分で切り上げずにその時間まで一切呼ばない(再起動しても)', async () => {
    let limited = true;
    const { r, calls, tick } = limitRoom(() => (limited ? tooMany(68167) : new Response(JSON.stringify({ items: [] }), { status: 200 })));
    let res = await r.handle(req({ path: '/api/search', query: { q: 'a' } }));
    assert.strictEqual(res.status, 429, JSON.stringify(res.json));
    assert.ok(res.json.error.includes('約18時間57分'), res.json.error);
    assert.strictEqual(calls.length, 1);
    const st = r.stateJson();
    assert.ok(st.rateLimitMs > 68000 * 1000, '画面に残り時間が出ない: ' + st.rateLimitMs);
    // 以前は600秒で切り上げて再試行していた(その再試行で制限が延びることがある)
    tick(601 * 1000);
    res = await r.handle(req({ path: '/api/search', query: { q: 'a' } }));
    assert.strictEqual(res.status, 429);
    await r.pollTick();
    assert.strictEqual(calls.length, 1, '制限中にSpotifyを呼んだ: ' + calls.join(' | '));
    assert.ok(/待っています/.test(r.pollErr), r.pollErr);
    // 保存→復元(再起動・更新の反映)しても待ち続ける
    const b = newRoom({ now: () => 1_000_000 + 602 * 1000, fetch: async () => { throw new Error('呼んではいけない'); } });
    b.restore(JSON.parse(JSON.stringify(r.snapshot())));
    b.tokens = r.tokens;
    await b.pollTick();
    assert.ok(/待っています/.test(b.pollErr), String(b.pollErr));
    // 時間が来たら再開し、表示も消える
    tick(68167 * 1000);
    limited = false;
    res = await r.handle(req({ path: '/api/search', query: { q: 'a' } }));
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(r.stateJson().rateLimitMs, null);
  });

  await test('回数の上限(QUOTA_EXCEEDED)で待ち時間の指定が無ければ1時間待つ。指定が無い普通の制限は少しずつ長く待つ', async () => {
    const q = limitRoom(() => tooMany(null, JSON.stringify({ error: { status: 429, message: 'quota', reason: 'QUOTA_EXCEEDED' } })));
    await q.r.handle(req({ path: '/api/search', query: { q: 'a' } }));
    assert.strictEqual(q.r.rateLimitRemainingMs(), 3600 * 1000);

    let ok = false;
    const n = limitRoom(() => (ok ? new Response(JSON.stringify({ items: [] }), { status: 200 }) : tooMany(null)));
    await n.r.handle(req({ path: '/api/search', query: { q: 'a' } }));
    assert.strictEqual(n.r.rateLimitRemainingMs(), 5000);
    n.tick(5000);
    await n.r.handle(req({ path: '/api/search', query: { q: 'a' } }));
    assert.strictEqual(n.r.rateLimitRemainingMs(), 10000, '続けて止められたら長く待つ');
    n.tick(10000);
    ok = true;
    await n.r.handle(req({ path: '/api/search', query: { q: 'a' } }));
    assert.strictEqual(n.r.rateLimitStreak, 0);
  });

  await test('友だちのプレイリストを開き直しても、少しの間はSpotifyへ聞き直さない(お気に入りは追加したら聞き直す)', async () => {
    const { r, calls } = libRoom((c) => {
      if (c.startsWith('GET /playlists/P1/items')) return ok({ items: plItemsShort(), next: null, offset: 0, total: 2 });
      if (c.startsWith('GET /me/tracks')) return ok({ items: plItemsShort(), next: null, total: 2 });
      if (c.startsWith('PUT /me/library')) return ok();
      return err(404, 'Not found');
    });
    r.guests.g1 = guestTok('user-library-read user-library-modify playlist-read-private');
    for (let i = 0; i < 3; i++) {
      const res = await r.handle(req({ path: '/api/my/playlist-tracks', query: { clientId: 'g1', id: 'P1', offset: '0' } }));
      assert.strictEqual(res.json.tracks.length, 2);
    }
    assert.strictEqual(calls.filter((c) => c.includes('/playlists/P1')).length, 1, calls.join(' | '));
    await r.handle(req({ path: '/api/my/liked', query: { clientId: 'g1' } }));
    await r.handle(req({ path: '/api/my/liked', query: { clientId: 'g1' } }));
    assert.strictEqual(calls.filter((c) => c.startsWith('GET /me/tracks')).length, 1);
    await r.handle(req({ method: 'POST', path: '/api/my/save', body: { clientId: 'g1', uri: 'spotify:track:Z' } }));
    await r.handle(req({ path: '/api/my/liked', query: { clientId: 'g1' } }));
    assert.strictEqual(calls.filter((c) => c.startsWith('GET /me/tracks')).length, 2, '追加した曲がお気に入り一覧に出ない');
  });

  console.log('長いプレイリスト');

  const plItems = (from, n) => Array.from({ length: n }, (_, i) => ({ track: { id: 'T' + (from + i), uri: 'spotify:track:T' + (from + i), name: 'S' + (from + i), artists: [{ name: 'a' }], duration_ms: 1000 } }));

  await test('友だちのプレイリスト: 入れ子の形で返ってきても次のページ位置が分かる', async () => {
    const { r, calls } = libRoom((c) => {
      if (c.startsWith('GET /playlists/P1/items')) return ok({ items: { items: plItems(50, 50), next: 'x', offset: 50, total: 230 } });
      return err(404, 'Not found');
    });
    r.guests.g1 = guestTok('playlist-read-private');
    const res = await r.handle(req({ path: '/api/my/playlist-tracks', query: { clientId: 'g1', id: 'P1', offset: '50' } }));
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(res.json.tracks.length, 50);
    assert.strictEqual(res.json.tracks[0].uri, 'spotify:track:T50');
    assert.strictEqual(res.json.nextOffset, 100);
    assert.ok(calls[0].includes('offset=50'), calls[0]);
  });

  await test('途中に追加できない曲だけのページがあっても、そこで止まらず次へ進む', async () => {
    const { r, calls } = libRoom((c) => {
      if (c.startsWith('GET /playlists/P1/items')) return ok({ items: [{ track: null }, { track: null }], next: 'x', offset: 100, total: 230 });
      if (c.startsWith('GET /playlists/P1?')) return ok({ tracks: { items: plItems(0, 100), next: 'x', offset: 0, total: 230 } });
      return err(404, 'Not found');
    });
    r.guests.g1 = guestTok('playlist-read-private');
    const res = await r.handle(req({ path: '/api/my/playlist-tracks', query: { clientId: 'g1', id: 'P1', offset: '100' } }));
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(res.json.tracks.length, 0);
    assert.strictEqual(res.json.nextOffset, 102);
    assert.ok(!calls.some((c) => c.startsWith('GET /playlists/P1?')), '2ページ目以降に、1ページ目の曲が返る取り方をした: ' + calls.join(' | '));
  });

  await test('ホストの予備プレイリストも、次のページの印が無くても全体の件数まで全部読む', async () => {
    const { r } = libRoom((c) => {
      const m = c.match(/^GET \/playlists\/P1\/items\?limit=(\d+)&offset=(\d+)/);
      if (m) {
        const off = Number(m[2]);
        return ok({ items: { items: plItems(off, Math.min(50, 230 - off)), offset: off, total: 230 } });
      }
      return err(404, 'Not found');
    });
    r.tokens = { access_token: 'h', refresh_token: 'r', expires_at: Date.now() + 3600e3 };
    await r.loadPlaylist('P1', { name: 'PL', image: null });
    assert.strictEqual(r.fallback.tracks.length, 230);
    assert.strictEqual(new Set(r.fallback.tracks.map((t) => t.uri)).size, 230, '同じ曲が重複している');
    assert.strictEqual(r.fallback.tracks[229].uri, 'spotify:track:T229');
  });

  console.log('リクエストの番号・全部消す');

  await test('曲を追加すると「次に再生」の何番目に入ったかが返る(同じ人の曲は続かない順で数える)', async () => {
    const r = newRoom({ fetch: fakeSpotify() });
    const add = (uri, user, cid) => r.handle(req({ method: 'POST', path: '/api/queue', body: { uri, name: uri, user, clientId: cid } }));
    assert.strictEqual((await add('spotify:track:A1', 'たろう', 'taro')).json.position, 1);
    assert.strictEqual((await add('spotify:track:A2', 'たろう', 'taro')).json.position, 2);
    // はなの曲は、たろうの2曲目より前に入る
    assert.strictEqual((await add('spotify:track:B1', 'はな', 'hana')).json.position, 2);
    const st = r.stateJson();
    assert.deepStrictEqual(st.preview.map((t) => t.name), ['spotify:track:A1', 'spotify:track:B1', 'spotify:track:A2']);
  });

  await test('ホスト画面から、リクエスト待ちの曲を全部消せる(Spotifyに投入済みの1曲は残る)', async () => {
    const r = newRoom({ fetch: fakeSpotify(), hostCode: 'HOSTPW' });
    for (const [uri, user, cid] of [['spotify:track:A1', 'たろう', 'taro'], ['spotify:track:B1', 'はな', 'hana'], ['spotify:track:A2', 'たろう', 'taro']]) {
      await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri, name: uri, user, clientId: cid } }));
    }
    r.queuedTrack = { ...r.pending[0], source: 'request' };
    // みんな用の合言葉ではできない
    let res = await r.handle(req({ method: 'POST', path: '/api/host/clear-requests', body: { clientId: 'taro' } }));
    assert.strictEqual(res.status, 403);
    assert.strictEqual(r.pending.length, 3);
    res = await r.handle(req({ hostCode: 'HOSTPW', method: 'POST', path: '/api/host/clear-requests', body: { clientId: 'host-phone' } }));
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.deepStrictEqual([res.json.removed, res.json.kept], [2, 1]);
    assert.deepStrictEqual(r.pending.map((t) => t.uri), ['spotify:track:A1'], '投入済みの曲まで消した');
    // ホスト用の合言葉が未設定なら、ホストの端末からだけ
    const r2 = newRoom({ fetch: fakeSpotify() });
    await r2.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A1', name: 'A1', user: 'たろう', clientId: 'taro' } }));
    res = await r2.handle(req({ method: 'POST', path: '/api/host/clear-requests', body: { clientId: 'taro' } }));
    assert.strictEqual(res.status, 403);
    assert.strictEqual(r2.pending.length, 1);
  });

  console.log('LINEの中→外のブラウザへの引き継ぎ');

  const handoffRoom = () => {
    let clock = Date.UTC(2026, 11, 23, 12, 0, 0);
    const r = newRoom({ fetch: fakeSpotify(), now: () => clock });
    const call = (method, path, body = {}, query = {}) => r.handle(req({ method, path, body, query }));
    return { r, call, advance: (ms) => (clock += ms) };
  };

  await test('引き継ぐと、名前・リクエスト・Spotify連携が外のブラウザへ移り、LINEの中のIDは使えなくなる', async () => {
    const { r, call } = handoffRoom();
    assert.strictEqual((await call('POST', '/api/name', { name: 'たろう', clientId: 'line-cid' })).status, 200);
    await call('POST', '/api/queue', { uri: 'spotify:track:A1', name: 'A1', user: 'たろう', clientId: 'line-cid' });
    r.guests['line-cid'] = { access_token: 'g', name: 'Taro', id: 'taro' };
    const made = await call('POST', '/api/handoff', { clientId: 'line-cid' });
    assert.strictEqual(made.status, 200);
    assert.match(made.json.token, /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(made.json).includes('line-cid'), '合図に端末のIDが入っている');
    const got = await call('POST', '/api/handoff/claim', { token: made.json.token, clientId: 'safari-cid' });
    assert.strictEqual(got.status, 200, JSON.stringify(got.json));
    assert.strictEqual(got.json.name, 'たろう');
    assert.strictEqual(r.pending[0].clientId, 'safari-cid');
    assert.ok(r.guests['safari-cid'] && !r.guests['line-cid'], 'Spotify連携が移っていない');
    assert.strictEqual((await call('GET', '/api/me', {}, { clientId: 'line-cid' })).json.connected, false);
    // 名前は外のブラウザのもの。LINEの中の古いIDでは使えない
    assert.strictEqual((await call('POST', '/api/name', { name: 'たろう', clientId: 'safari-cid' })).status, 200);
    assert.strictEqual((await call('POST', '/api/name', { name: 'たろう', clientId: 'line-cid' })).status, 409);
    // 自分の曲の取り消しは、新しいIDでだけできる
    const id = r.pending[0].id;
    assert.strictEqual((await call('DELETE', `/api/queue/${id}`, { clientId: 'line-cid' })).status, 403);
    assert.strictEqual((await call('DELETE', `/api/queue/${id}`, { clientId: 'safari-cid' })).status, 200);
  });

  await test('外のブラウザに前から同じ名前があっても、LINEの中の自分とまとまる(名前を聞かれない)', async () => {
    const { r, call, advance } = handoffRoom();
    // 何日か前に、外のブラウザで「やま」として使っていた
    await call('POST', '/api/name', { name: 'やま', clientId: 'safari-cid' });
    r.guests['safari-cid'] = { access_token: 'mine', name: 'Yama', id: 'yama' };
    advance(5 * 24 * 3600 * 1000);
    // 今日はLINEの中で「やま」を使った
    assert.strictEqual((await call('POST', '/api/name', { name: 'やま', clientId: 'line-cid' })).status, 200);
    await call('POST', '/api/queue', { uri: 'spotify:track:A1', name: 'A1', user: 'やま', clientId: 'line-cid' });
    r.guests['line-cid'] = { access_token: 'other', name: 'Other', id: 'other' };
    const token = (await call('POST', '/api/handoff', { clientId: 'line-cid' })).json.token;
    assert.strictEqual((await call('POST', '/api/name', { name: 'やま', clientId: 'safari-cid' })).status, 409);
    // 名前が違えばまとめない(合図も無駄にしない)
    assert.strictEqual((await call('POST', '/api/handoff/claim', { token, clientId: 'safari-cid', name: 'べつ' })).status, 409);
    assert.strictEqual(r.pending[0].clientId, 'line-cid');
    const got = await call('POST', '/api/handoff/claim', { token, clientId: 'safari-cid', name: 'やま' });
    assert.strictEqual(got.status, 200, JSON.stringify(got.json));
    assert.strictEqual((await call('POST', '/api/name', { name: 'やま', clientId: 'safari-cid' })).status, 200);
    assert.strictEqual(r.pending[0].clientId, 'safari-cid');
    // 前からの自分の連携は上書きされない
    assert.strictEqual(r.guests['safari-cid'].id, 'yama');
    assert.ok(!r.guests['line-cid']);
  });

  await test('引き継ぎの合図は1回だけ・10分だけ使える', async () => {
    const { call, advance } = handoffRoom();
    await call('POST', '/api/name', { name: 'はな', clientId: 'line-cid' });
    const t1 = (await call('POST', '/api/handoff', { clientId: 'line-cid' })).json.token;
    assert.strictEqual((await call('POST', '/api/handoff/claim', { token: t1, clientId: 'safari-1' })).status, 200);
    assert.strictEqual((await call('POST', '/api/handoff/claim', { token: t1, clientId: 'safari-2' })).status, 410, '2回使えてしまう');
    const t2 = (await call('POST', '/api/handoff', { clientId: 'safari-1' })).json.token;
    advance(11 * 60 * 1000);
    assert.strictEqual((await call('POST', '/api/handoff/claim', { token: t2, clientId: 'safari-3' })).status, 410, '期限切れでも使えてしまう');
    assert.strictEqual((await call('POST', '/api/handoff/claim', { token: 'x'.repeat(32), clientId: 'safari-4' })).status, 410);
  });

  await test('誰かが自分の合図入りのリンクを配っても、開いた人のIDやSpotify連携は横から使えない', async () => {
    const { r, call } = handoffRoom();
    await call('POST', '/api/name', { name: 'いたずら', clientId: 'evil-cid' });
    const t = (await call('POST', '/api/handoff', { clientId: 'evil-cid' })).json.token;
    // 何も知らない人が、そのリンクを初めてのブラウザで開いた
    await call('POST', '/api/handoff/claim', { token: t, clientId: 'victim-cid' });
    // そのあと、開いた人が自分のSpotifyを連携した
    r.guests['victim-cid'] = { access_token: 'victim-token', name: 'Victim', id: 'victim' };
    // リンクを配った人のIDでは、開いた人の連携を使えない(古いIDは空になっている)
    assert.strictEqual((await call('GET', '/api/me', {}, { clientId: 'evil-cid' })).json.connected, false);
    assert.strictEqual((await call('GET', '/api/my/liked', {}, { clientId: 'evil-cid' })).status >= 400, true);
    assert.ok(!Object.values(r.handoffs).some((h) => h.cid === 'victim-cid'), '開いた人のIDが合図として残っている');
  });

  console.log('友だちが大勢で同時に使ったとき(Spotifyへのアクセス量)');

  /**
   * 時計つきの偽Spotify。検索・お気に入り・プレイリスト・再生状態・キューに答える。
   * 曲は3分ごとに進み、キューに入っている曲があればそれが次に流れる
   */
  const partyRoom = (opts = {}) => {
    let clock = Date.UTC(2026, 11, 19, 11, 0, 0);
    const calls = [];
    const DUR = 180000;
    const queue = [];
    let cur = { uri: 'spotify:track:F0000000000000000', start: clock };
    // lag: スキップしても、この時間は「前の曲」と答える(本物のSpotifyの反映の遅れ)
    let before = null;
    let changedAt = 0;
    const plays = [];
    const sleepy = { on: false }; // 長く止めて、流している端末が見えなくなった状態
    // 一時停止した時刻(再生中は null)。stateLag の間は、止める・再生する・頭出しの前の状態を答える
    let pausedAt = null;
    let old = null;
    const change = (fn) => {
      old = { until: clock + (opts.stateLag || 0), playing: pausedAt === null, start: cur.start };
      fn();
    };
    let n = 0;
    const tr = (uri, name = uri.slice(-6)) => ({ id: uri.split(':')[2], uri, name, artists: [{ name: 'a' }], duration_ms: DUR, album: { images: [] } });
    const page = (prefix, count) => ({ items: Array.from({ length: count }, (_, i) => ({ track: tr(`spotify:track:${prefix}${String(i).padStart(16 - prefix.length, '0')}`) })), next: null, total: count });
    const r = newRoom({
      now: () => clock,
      fetch: async (url, o = {}) => {
        const u = new URL(url);
        const method = o.method || 'GET';
        const p = u.pathname.replace(/^\/v1/, '');
        calls.push({ at: clock, call: `${method} ${p}` });
        const custom = opts.respond && opts.respond(method, p, u);
        if (custom) return custom;
        // frozen: 一時停止中(曲が進まない)
        if (opts.frozen && opts.frozen()) cur.start = clock - Math.min(clock - cur.start, 5000);
        if (pausedAt !== null && clock > pausedAt) {
          cur.start += clock - pausedAt;
          pausedAt = clock;
        }
        while (clock - cur.start >= DUR) {
          const next = queue.shift() || `spotify:track:F${String(++n).padStart(15, '0')}`;
          cur = { uri: next, start: cur.start + DUR };
        }
        if (p === '/me') return ok({ id: 'host-id', display_name: 'host' });
        if (p === '/search') {
          const q = u.searchParams.get('q');
          return ok({ tracks: { items: [tr(`spotify:track:S${String(Math.abs([...q].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)) % 1e9).padStart(15, '0')}`, q)] } });
        }
        if (sleepy.on && p.startsWith('/me/player')) {
          if (u.searchParams.get('device_id') === 'd') sleepy.on = false;
          else if (p === '/me/player' && method === 'GET') return new Response(null, { status: 204 });
          else return err(404, 'Player command failed: No active device found');
        }
        if (p === '/me/player') {
          const c = opts.lag && before && clock - changedAt < opts.lag ? before : cur;
          if (old && clock < old.until && c === cur) {
            return ok({ is_playing: old.playing, progress_ms: clock - old.start, repeat_state: 'off', item: tr(c.uri), device: { id: 'd', name: 'phone', type: 'Smartphone' } });
          }
          return ok({ is_playing: pausedAt === null, progress_ms: clock - c.start, repeat_state: 'off', item: tr(c.uri), device: { id: 'd', name: 'phone', type: 'Smartphone' } });
        }
        if (p === '/me/player/queue' && method === 'GET') return ok({ queue: queue.map((x) => tr(x)) });
        if (p === '/me/player/queue' && method === 'POST') {
          queue.push(u.searchParams.get('uri'));
          return ok();
        }
        if (p === '/me/player/play' && method === 'PUT') {
          const body = JSON.parse(o.body || '{}');
          if (body.uris && body.uris[0]) {
            before = cur;
            changedAt = clock;
            cur = { uri: body.uris[0], start: clock };
            plays.push(cur.uri);
            pausedAt = null;
          } else change(() => (pausedAt = null));
          return ok();
        }
        if (p === '/me/player/pause' && method === 'PUT') {
          if (pausedAt !== null) return err(403, 'Player command failed: Restriction violated');
          change(() => (pausedAt = clock));
          return ok();
        }
        if (p === '/me/player/seek' && method === 'PUT') {
          change(() => (cur.start = clock - Number(u.searchParams.get('position_ms'))));
          return ok();
        }
        if (p === '/me/player/next' && method === 'POST') {
          before = cur;
          changedAt = clock;
          cur = { uri: queue.shift() || `spotify:track:F${String(++n).padStart(15, '0')}`, start: clock };
          plays.push(cur.uri);
          return ok();
        }
        if (p === '/me/tracks' && method === 'GET') return ok(page('L', 50));
        if (p === '/me/playlists') return ok({ items: [{ id: 'PL00000000000000000001', name: 'mix', images: [], tracks: { total: 120 } }], next: null, total: 1 });
        if (p.startsWith('/playlists/')) return ok({ ...page('P' + u.searchParams.get('offset'), 50), total: 120, offset: Number(u.searchParams.get('offset') || 0) });
        if (p === '/me/library/contains') return ok(u.searchParams.get('uris').split(',').map(() => false));
        if (p === '/me/library' && method === 'PUT') return ok();
        return err(404, 'not found ' + p);
      },
    });
    r.tokens = { access_token: 'h', refresh_token: 'r', expires_at: clock + 365 * 24 * 3600e3 };
    const guest = (i) => ({ access_token: 'g' + i, refresh_token: 'r', expires_at: clock + 365 * 24 * 3600e3, name: 'g' + i, id: 'u' + i, scope: 'user-library-read user-library-modify playlist-read-private' });
    return { r, calls, tick: (ms) => (clock += ms), now: () => clock, guest, queue, plays, sleepy };
  };
  const spotifyCalls = (calls, re) => calls.filter((c) => re.test(c.call)).length;

  const skipParty = async (opts) => {
    const p = partyRoom(opts);
    for (let i = 1; i <= 5; i++) {
      await p.r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: `spotify:track:R${i}00000000000000`, name: 'R' + i, user: 'u' + i, clientId: 'phone' + i } }));
    }
    await p.r.pollTick();
    p.tick(20000);
    await p.r.pollTick();
    return { ...p, skip: () => p.r.handle(req({ method: 'POST', path: '/api/skip' })) };
  };
  const order = (plays) => plays.map((u) => u.split(':')[2].slice(0, 2));

  await test('アプリのスキップを続けて押しても、リクエストの順に進む(関係ない曲や、飛ばした曲が流れない)', async () => {
    // Spotifyの返事が遅れて、しばらく前の曲のままでも同じ
    for (const lag of [0, 1500]) {
      const { r, skip, plays, tick, queue } = await skipParty({ lag });
      for (let i = 0; i < 4; i++) {
        assert.strictEqual((await skip()).status, 200);
        tick(800);
        await r.pollTick();
        tick(400);
      }
      for (let i = 0; i < 4; i++) {
        tick(3000);
        await r.pollTick();
      }
      assert.deepStrictEqual(order(plays), ['R1', 'R2', 'R3', 'R4'], `反映の遅れ${lag}ミリ秒`);
      assert.deepStrictEqual(order(queue), ['R5'], '次の1曲だけがSpotifyに入っているはず');
      assert.strictEqual(r.playback.track.uri, 'spotify:track:R400000000000000', '画面の曲が更新されない');
      assert.strictEqual(r.history[0].name, 'R4');
    }
  });

  await test('スキップを同時に2回押しても、1つずつ順番に進む', async () => {
    const { skip, plays, queue, calls } = await skipParty({ lag: 1500 });
    const before = calls.length;
    const res = await Promise.all([skip(), skip()]);
    assert.deepStrictEqual(res.map((x) => x.status), [200, 200]);
    assert.deepStrictEqual(order(plays), ['R1', 'R2']);
    assert.deepStrictEqual(order(queue), ['R3']);
    assert.ok(calls.length - before <= 6, 'Spotifyを呼びすぎ: ' + calls.slice(before).map((c) => c.call).join(' | '));
  });

  await test('スキップに失敗したら、次の曲は「流れた」ことにならない', async () => {
    const { r, skip, tick } = await skipParty({
      respond: (m, p) => (p === '/me/player/next' ? { ok: false, status: 404, headers: { get: () => null }, text: async () => '{"error":{"message":"No active device found"}}', json: async () => ({}) } : null),
    });
    assert.ok((await skip()).status >= 400);
    tick(1000);
    await r.pollTick();
    assert.strictEqual(r.queuedTrack.name, 'R1');
    assert.strictEqual(r.pending.length, 5);
    assert.strictEqual(r.history.length, 0);
  });

  const playerCall = (r, action) => r.handle(req({ method: 'POST', path: '/api/host/player', body: { action } }));
  /** ms の間、実際と同じ間隔(1.2秒)で確認を続ける */
  const watch = async (p, ms) => {
    for (let t = 0; t < ms; t += 1200) {
      p.tick(1200);
      await p.r.pollTick();
    }
  };

  await test('一時停止・再生ボタン: すぐ画面に出て、Spotifyの返事が遅れても元に戻らない', async () => {
    const p = await skipParty({ stateLag: 2000 });
    const { r } = p;
    const shown = [];
    r.onChange = () => shown.push(r.playback.isPlaying);
    assert.strictEqual((await playerCall(r, 'pause')).status, 200);
    assert.strictEqual(r.playback.isPlaying, false);
    const pos = r.positionNow();
    await watch(p, 60000);
    assert.ok(!shown.includes(true), '止めたのに「再生中」に戻った');
    assert.ok(Math.abs(r.positionNow() - pos) < 3000, '止めているのに再生位置が進んだ');
    // Spotifyアプリ側ですでに止まっていても、エラーにしない
    assert.strictEqual((await playerCall(r, 'pause')).status, 200);
    shown.length = 0;
    assert.strictEqual((await playerCall(r, 'resume')).status, 200);
    await watch(p, 10000);
    assert.ok(!shown.includes(false), '再生したのに「一時停止中」に戻った');
    assert.strictEqual(p.plays.length, 0, '別の曲に切り替わった: ' + order(p.plays));
    assert.strictEqual(r.queuedTrack.name, 'R1');
  });

  await test('長く止めて端末が見えなくなっても、再生ボタンで最後の端末から流し直せる', async () => {
    const p = await skipParty({});
    const { r } = p;
    await playerCall(r, 'pause');
    await watch(p, 5000);
    p.sleepy.on = true;
    await watch(p, 5000);
    assert.strictEqual(r.playback.active, false);
    assert.strictEqual(r.playback.canResume, true);
    assert.strictEqual((await playerCall(r, 'resume')).status, 200);
    await watch(p, 5000);
    assert.strictEqual(r.playback.isPlaying, true);
    assert.strictEqual(p.plays.length, 0);
    assert.strictEqual(r.queuedTrack.name, 'R1');
  });

  await test('戻るボタン: 曲の途中なら頭から。終わり際に押しても、次の曲へ飛ばない', async () => {
    const p = await skipParty({ stateLag: 2000 });
    const { r } = p;
    await p.skip();
    await watch(p, 170000); // 180秒の曲の残り約10秒
    assert.strictEqual(r.playback.track.uri, 'spotify:track:R100000000000000');
    const res = await playerCall(r, 'back');
    assert.strictEqual(res.json.restarted, true);
    await watch(p, 20000);
    assert.deepStrictEqual(order(p.plays), ['R1']);
    assert.strictEqual(r.playback.track.uri, 'spotify:track:R100000000000000');
    assert.ok(r.positionNow() < 25000);
  });

  await test('戻るボタン: 頭のほうなら前の曲へ。飛ばされた曲(リクエスト)は無くならず、あとで流れる', async () => {
    for (const lag of [0, 1500]) {
      const p = await skipParty({ lag });
      const { r } = p;
      await p.skip(); // R1
      await watch(p, 5000);
      await p.skip(); // R2(間違えて押した)
      const res = await playerCall(r, 'back');
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      assert.strictEqual(res.json.name, 'R1');
      assert.strictEqual(r.playback.track.name, 'R1');
      assert.deepStrictEqual(r.history.map((t) => t.name), ['R1']);
      assert.ok(r.pending.some((t) => t.name === 'R2'), 'R2 のリクエストが消えた');
      await watch(p, 10000);
      assert.deepStrictEqual(order(p.plays), ['R1', 'R2', 'R1'], '戻った曲が途中で切られた');
      await watch(p, 8 * 180000);
      // 投入済みだった R3 の次に、返した R2 が流れる。どの曲も1回ずつ
      const names = r.history.map((t) => t.name).reverse();
      assert.deepStrictEqual(names.slice(0, 5), ['R1', 'R3', 'R2', 'R4', 'R5'], `反映の遅れ${lag}`);
      assert.deepStrictEqual(order(p.plays).filter((x) => x === 'R3' || x === 'R4'), [], '補正が起きた');
    }
  });

  await test('戻るボタン: 続けて押すと、さらに前の曲へ。記録が無くなったら今の曲の頭へ', async () => {
    const p = await skipParty({ lag: 1500 });
    const { r } = p;
    for (let i = 0; i < 3; i++) await p.skip();
    assert.strictEqual((await playerCall(r, 'back')).json.name, 'R2');
    assert.strictEqual((await playerCall(r, 'back')).json.name, 'R1');
    assert.strictEqual((await playerCall(r, 'back')).json.restarted, true);
    await watch(p, 5000);
    assert.strictEqual(r.playback.track.uri, 'spotify:track:R100000000000000');
    assert.deepStrictEqual(r.pending.map((t) => t.name).sort(), ['R2', 'R3', 'R4', 'R5']);
  });

  await test('再生中のボタンはホストだけ。連打してもSpotifyを呼びすぎない', async () => {
    const p = await skipParty({});
    p.r.hostCode = 'HOSTPW';
    const denied = await playerCall(p.r, 'pause');
    assert.strictEqual(denied.status, 403);
    assert.strictEqual(p.r.playback.isPlaying, true);
    p.r.hostCode = '';
    assert.strictEqual((await playerCall(p.r, 'constructor')).status, 400);
    const before = p.calls.length;
    const res = await Promise.all(Array.from({ length: 100 }, (_, i) => (i % 3 ? p.skip() : playerCall(p.r, i % 2 ? 'resume' : 'pause'))));
    assert.ok(p.calls.length - before <= 60, `${p.calls.length - before}回呼んだ`);
    assert.strictEqual(res.filter((x) => x.status === 200).length, 12);
    assert.ok(res.slice(12).every((x) => x.status === 503 && x.json.busy && x.json.retryMs > 0));
    p.tick(31000); // 少し待てば、また押せる
    assert.strictEqual((await p.skip()).status, 200);
  });

  await test('検索などの閲覧は30秒に25回まで。超えたら「混み合っています」と返し、再生の見張りは止めない', async () => {
    const { r, calls, tick } = partyRoom();
    const results = [];
    for (let i = 0; i < 30; i++) results.push(await r.handle(req({ path: '/api/search', query: { q: 'song' + i } })));
    assert.strictEqual(results.filter((x) => x.status === 200).length, 25);
    const busy = results.filter((x) => x.status === 503);
    assert.strictEqual(busy.length, 5);
    assert.ok(busy.every((x) => x.json.busy === true && x.json.retryMs > 0 && x.json.retryMs <= 30000), JSON.stringify(busy[0].json));
    assert.ok(/混み合っています/.test(busy[0].json.error), busy[0].json.error);
    assert.strictEqual(spotifyCalls(calls, /\/search/), 25, '断ったのにSpotifyを呼んだ');
    // 再生の確認と次の曲の投入は、閲覧が上限でも行う
    await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:A000000000000000', name: 'A', user: 'たろう', clientId: 'taro-phone' } }));
    await r.pollTick();
    assert.strictEqual(r.pollErr, null, String(r.pollErr));
    assert.ok(spotifyCalls(calls, /GET \/me\/player$/) >= 1);
    assert.ok(spotifyCalls(calls, /POST \/me\/player\/queue/) === 1, calls.map((c) => c.call).join(' | '));
    // 30秒たてば、また検索できる
    tick(30000);
    assert.strictEqual((await r.handle(req({ path: '/api/search', query: { q: 'again' } }))).status, 200);
  });

  await test('同じ言葉の検索は、全角・大文字・空白が違っても、しばらくSpotifyに聞き直さない', async () => {
    const { r, calls, tick } = partyRoom();
    for (const q of ['YOASOBI', 'yoasobi', 'ＹＯＡＳＯＢＩ', '  yoasobi ', 'Yoasobi']) {
      const res = await r.handle(req({ path: '/api/search', query: { q } }));
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.tracks.length, 1);
    }
    assert.strictEqual(spotifyCalls(calls, /\/search/), 1, calls.map((c) => c.call).join(' | '));
    await r.handle(req({ path: '/api/search', query: { q: 'ado  show' } }));
    await r.handle(req({ path: '/api/search', query: { q: 'ado show' } }));
    assert.strictEqual(spotifyCalls(calls, /\/search/), 2);
    tick(31 * 60 * 1000);
    await r.handle(req({ path: '/api/search', query: { q: 'yoasobi' } }));
    assert.strictEqual(spotifyCalls(calls, /\/search/), 3, '古い検索結果を使い続けている');
    // 長すぎる言葉は100文字で切る
    await r.handle(req({ path: '/api/search', query: { q: 'x'.repeat(500) } }));
    assert.ok(calls[calls.length - 1].call.startsWith('GET /search'));
  });

  await test('1時間の閲覧が600回を超えたら、閲覧だけしばらく休む(リクエストの追加と再生は続く)', async () => {
    const { r, calls, tick } = partyRoom();
    for (let i = 0; i < 600; i++) {
      const res = await r.handle(req({ path: '/api/search', query: { q: 'w' + i } }));
      assert.strictEqual(res.status, 200, `${i}回目: ${JSON.stringify(res.json)}`);
      tick(1300);
    }
    const res = await r.handle(req({ path: '/api/search', query: { q: 'over' } }));
    assert.strictEqual(res.status, 503);
    assert.ok(/休みます/.test(res.json.error) && res.json.retryMs > 60 * 1000, JSON.stringify(res.json));
    assert.strictEqual(spotifyCalls(calls, /\/search/), 600);
    const add = await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:B000000000000000', name: 'B', user: 'はな', clientId: 'hana-phone' } }));
    assert.strictEqual(add.status, 200, JSON.stringify(add.json));
    await r.pollTick();
    assert.strictEqual(r.pollErr, null, String(r.pollErr));
    assert.strictEqual(r.queuedTrack && r.queuedTrack.uri, 'spotify:track:B000000000000000');
    tick(res.json.retryMs);
    assert.strictEqual((await r.handle(req({ path: '/api/search', query: { q: 'later' } }))).status, 200);
  });

  await test('リピートがオンに戻され続けても、オフにする操作は1分に1回まで', async () => {
    let repeatPuts = 0;
    const { r, tick } = partyRoom({
      respond: (method, p) => {
        if (p === '/me/player/repeat') {
          repeatPuts++;
          return ok();
        }
        if (p === '/me/player') return ok({ is_playing: true, progress_ms: 1000, repeat_state: 'context', item: { id: 'R0000000000000000', uri: 'spotify:track:R0000000000000000', name: 'R', artists: [], duration_ms: 600000 }, device: { id: 'd' } });
        return null;
      },
    });
    for (let i = 0; i < 8; i++) {
      await r.pollTick();
      tick(10000);
    }
    assert.strictEqual(repeatPuts, 2, `70秒の間に${repeatPuts}回オフにした`);
  });

  await test('次の曲を入れられない状態(端末が見つからない等)が続いても、確認のたびに呼ばず間をあける。直ったらすぐ入る', async () => {
    let broken = true;
    const { r, calls, tick } = partyRoom({
      respond: (method, p) => (broken && ((p === '/me/player/queue' && method === 'POST') || p === '/me/player/play') ? err(404, 'Player command failed: No active device found') : null),
    });
    await r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: 'spotify:track:C000000000000000', name: 'C', user: 'たろう', clientId: 'taro-phone' } }));
    for (let t = 0; t < 300000; t += 10000) {
      await r.pollTick();
      tick(10000);
    }
    const posts = spotifyCalls(calls, /POST \/me\/player\/queue/);
    assert.ok(posts <= 8, `5分で${posts}回も投入を試みた(以前は30回)`);
    assert.ok(r.pending.some((x) => x.uri === 'spotify:track:C000000000000000'), 'リクエストが消えた');
    broken = false;
    for (let t = 0; t < 130000 && !r.queuedTrack; t += 10000) {
      await r.pollTick();
      tick(10000);
    }
    const played = r.history.some((h) => h.uri === 'spotify:track:C000000000000000');
    assert.ok(played || (r.queuedTrack && r.queuedTrack.uri === 'spotify:track:C000000000000000'), '直っても投入されない: ' + JSON.stringify({ q: r.queuedTrack, p: r.pending.length, err: r.pollErr, retry: r.enqueueRetryAt - Date.UTC(2026, 11, 19, 11), last: calls.slice(-6).map((c) => c.call) }));
  });

  await test('再生の確認の間隔: 見ている人がいれば10秒・いなければ30秒。曲の終わりの直後には必ず確かめる', async () => {
    const { r, now } = partyRoom();
    const play = (progressMs) => (r.playback = { active: true, isPlaying: true, track: { durationMs: 200000 }, progressMs, fetchedAt: now() });
    r.queuedTrack = { id: 'q', source: 'request', uri: 'spotify:track:Q' };
    play(0);
    assert.strictEqual(r.nextPollDelay(10000, true), 10000);
    assert.strictEqual(r.nextPollDelay(10000, false), 30000);
    play(195000); // 残り5秒 → 終わって1.5秒後
    assert.strictEqual(r.nextPollDelay(10000, true), 6500);
    play(180000); // 残り20秒、見ている人なし → 21.5秒後
    assert.strictEqual(r.nextPollDelay(10000, false), 21500);
    r.queuedTrack = { id: 'q', source: 'playlist', uri: 'spotify:local:a:b:c:200', local: true };
    play(180000); // 次がローカルファイル → 残り8秒ごろに確かめる
    assert.strictEqual(r.nextPollDelay(10000, false), 12000);
    play(195000);
    assert.strictEqual(r.nextPollDelay(10000, true), 300);
    // 次の曲がまだSpotifyに入っていないのにリクエストがある → 見ている人がいなくても10秒
    r.queuedTrack = null;
    r.pending.push({ id: 'p', uri: 'spotify:track:P', name: 'P', owner: ownerKey('x') });
    play(0);
    assert.strictEqual(r.nextPollDelay(10000, false), 10000);
    assert.strictEqual(r.hasWork, true);
    r.pending = [];
    assert.strictEqual(r.hasWork, false);
    r.playback = { active: false };
    assert.strictEqual(r.nextPollDelay(10000, false), 30000);
  });

  await test('Spotifyに止められたとき、原因を後から確かめられるように記録する(再起動しても残る)', async () => {
    const { r } = partyRoom({ respond: (method, p) => (p === '/search' ? tooMany(3600, '{"error":{"status":429,"reason":"QUOTA_EXCEEDED"}}') : null) });
    await r.handle(req({ path: '/api/search', query: { q: 'a' } }));
    assert.ok(r.lastRateLimit, '記録が無い');
    assert.strictEqual(r.lastRateLimit.retryAfter, '3600');
    assert.strictEqual(r.lastRateLimit.quota, true);
    assert.strictEqual(r.lastRateLimit.endpoint, '/search');
    assert.ok(r.callStats.browse >= 1);
    const b = newRoom();
    b.restore(JSON.parse(JSON.stringify(r.snapshot())));
    assert.deepStrictEqual(b.lastRateLimit, r.lastRateLimit);
    assert.deepStrictEqual(b.callStats, r.callStats);
  });

  console.log('しばらく確認できなかった後(誰も使っていない間の休止・Spotifyの制限・再起動)');

  const addReq = (r, id, who = 'たろう') =>
    r.handle(req({ method: 'POST', path: '/api/queue', body: { uri: `spotify:track:${id}`, name: id, user: who, clientId: who + '-phone' } }));
  const playPuts = (calls) => spotifyCalls(calls, /PUT \/me\/player\/play/);

  await test('25分あいだが空いても、流れている曲を途中で切らず、流れ終わったリクエストを二度流さない', async () => {
    const { r, calls, tick } = partyRoom();
    await r.pollTick();
    await addReq(r, 'R1000000000000000');
    await r.pollTick();
    assert.strictEqual(r.queuedTrack && r.queuedTrack.uri, 'spotify:track:R1000000000000000');
    tick(25 * 60 * 1000); // この間にSpotify側ではR1が流れ終わり、別の曲が流れている
    await r.pollTick();
    assert.strictEqual(playPuts(calls), 0, '流れている曲を切って、古い曲を流し直した');
    assert.strictEqual(r.queuedTrack, null);
    assert.strictEqual(r.pending.length, 0, '流れ終わったリクエストが残っている');
    assert.ok(r.history.some((h) => h.uri === 'spotify:track:R1000000000000000'));
    // その後のリクエストは普通に入る
    await addReq(r, 'R2000000000000000', 'はな');
    await r.pollTick();
    assert.strictEqual(r.queuedTrack && r.queuedTrack.uri, 'spotify:track:R2000000000000000');
    assert.strictEqual(playPuts(calls), 0);
  });

  await test('空いた間に、入れておいた曲が流れ始めていたら「流れた」と記録する(途中から流し直さない)', async () => {
    const { r, calls, tick } = partyRoom();
    await r.pollTick();
    await addReq(r, 'R1000000000000000');
    await r.pollTick();
    tick(3 * 60 * 1000 + 60 * 1000); // 今の曲が終わってR1が1分ほど流れている
    await r.pollTick();
    assert.strictEqual(playPuts(calls), 0);
    assert.strictEqual(r.history[0] && r.history[0].uri, 'spotify:track:R1000000000000000');
    assert.strictEqual(r.playback.addedBy, 'たろう', '誰のリクエストか表示されない');
  });

  await test('空いた間も同じ曲のまま(一時停止など)なら、入れておいた曲はそのまま待たせる', async () => {
    let paused = false;
    const { r, calls, tick, queue } = partyRoom({
      frozen: () => paused,
      respond: (method, p) =>
        paused && p === '/me/player' && method === 'GET'
          ? ok({ is_playing: false, progress_ms: 5000, repeat_state: 'off', item: { id: 'F0000000000000000', uri: 'spotify:track:F0000000000000000', name: 'F0', artists: [], duration_ms: 180000 }, device: { id: 'd' } })
          : null,
    });
    await r.pollTick();
    await addReq(r, 'R1000000000000000');
    await r.pollTick();
    paused = true;
    tick(10 * 60 * 1000);
    await r.pollTick();
    assert.strictEqual(r.queuedTrack && r.queuedTrack.uri, 'spotify:track:R1000000000000000', '待っている曲を流れたことにした');
    assert.strictEqual(r.pending.length, 1);
    assert.strictEqual(spotifyCalls(calls, /POST \/me\/player\/queue/), 1, '二重に入れた');
    // Spotifyの「次に再生」から消えていたら(端末の切り替え等)、入れ直す
    queue.length = 0;
    tick(10 * 60 * 1000);
    await r.pollTick();
    assert.strictEqual(spotifyCalls(calls, /POST \/me\/player\/queue/), 2, '消えた曲を入れ直していない');
    assert.strictEqual(r.queuedTrack && r.queuedTrack.uri, 'spotify:track:R1000000000000000');
    assert.strictEqual(playPuts(calls), 0);
  });

  await test('短い曲(1分)が続いた場合も、確認の間隔の間に流れ終わった曲を流し直さない', async () => {
    const { r, now } = partyRoom();
    r.playback = { active: true, isPlaying: true, track: { durationMs: 60000 }, progressMs: 50000, fetchedAt: now() };
    r.queuedTrack = { id: 'q', source: 'request', uri: 'spotify:track:Q', durationMs: 60000 };
    assert.strictEqual(r.queuedMayHaveFinished(), false);
    const later = partyRoom();
    later.r.playback = r.playback;
    later.r.queuedTrack = r.queuedTrack;
    later.tick(10000 + 60000 + 1000); // 今の曲(残り10秒)+次の曲(60秒)が終わるだけの時間がたった
    assert.strictEqual(later.r.queuedMayHaveFinished(), true);
    r.playback = { active: false };
    assert.strictEqual(r.queuedMayHaveFinished(), false, '止まっているときは判断しない');
  });

  await test('再起動(更新の反映など)の直後も、入れておいた曲を二度流さない', async () => {
    const a = partyRoom();
    await a.r.pollTick();
    await addReq(a.r, 'R1000000000000000');
    await a.r.pollTick();
    const snap = JSON.parse(JSON.stringify(a.r.snapshot()));
    a.tick(3 * 60 * 1000 + 30 * 1000); // 再起動している間にR1が流れ始めた
    const b = newRoom({ now: a.now, fetch: a.r.fetch });
    b.restore(snap);
    b.tokens = a.r.tokens;
    await b.pollTick();
    assert.strictEqual(playPuts(a.calls), 0, '再起動後に、流れている曲を切った');
    assert.strictEqual(b.history[0] && b.history[0].uri, 'spotify:track:R1000000000000000');
    a.tick(3 * 60 * 1000); // R1が終わって次の曲へ
    await b.pollTick();
    assert.strictEqual(playPuts(a.calls), 0, 'R1が終わったときに、もう一度R1を流した');
  });

  await test('パーティーの想定(12人が40分間、検索・一覧・追加・お気に入り)でも、Spotifyへのアクセスが上限内に収まり、再生は一度も断られない', async () => {
    const { r, calls, tick, now, guest } = partyRoom();
    const FRIENDS = 12;
    const LINKED = 5; // 開発モードのSpotifyアプリは、連携できるのが5人まで
    for (let i = 0; i < LINKED; i++) r.guests['phone' + i] = guest(i);
    const start = now();
    const END = start + 40 * 60 * 1000;
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const statuses = { ok: 0, busy: 0, other: 0 };
    const busyWaits = [];
    const others = [];
    const call = async (q) => {
      const res = await r.handle(req(q));
      if (res.status === 200) statuses.ok++;
      else if (res.status === 503 && res.json.busy) {
        statuses.busy++;
        busyWaits.push(res.json.retryMs);
      } else {
        statuses.other++;
        others.push(`${q.path} ${res.status} ${JSON.stringify(res.json).slice(0, 120)}`);
      }
      return res;
    };
    // 友だちごとの「次に何かする時刻」
    const nextAt = Array.from({ length: FRIENDS }, () => start + Math.floor(rand() * 60000));
    let nextPoll = start;
    let lastTrack = null;
    let adds = 0;
    while (now() < END) {
      if (now() >= nextPoll) {
        await r.pollTick();
        nextPoll = now() + r.nextPollDelay(10000, true);
        // 曲が変わったら、連携している人の画面が「お気に入りに入っているか」を確かめる
        const t = r.playback && r.playback.track && r.playback.track.uri;
        if (t && t !== lastTrack) {
          lastTrack = t;
          for (let i = 0; i < LINKED; i++) await call({ path: '/api/my/saved', query: { clientId: 'phone' + i, uris: t } });
        }
      }
      for (let i = 0; i < FRIENDS; i++) {
        if (now() < nextAt[i]) continue;
        const cid = 'phone' + i;
        const linked = i < LINKED;
        const roll = rand();
        if (!linked || roll < 0.5) {
          // 検索: 打ちながら3回(0.5秒止まるごとに)検索して、1曲リクエスト
          const word = 'artist' + Math.floor(rand() * 40);
          for (const q of [word.slice(0, 3), word.slice(0, 6), word]) {
            await call({ path: '/api/search', query: { q } });
          }
          if (rand() < 0.5) continue;
          adds++;
          await call({ method: 'POST', path: '/api/queue', body: { uri: `spotify:track:Q${String(adds).padStart(15, '0')}`, name: 'Q' + adds, user: '友だち' + i, clientId: cid } });
        } else if (roll < 0.75) {
          await call({ path: '/api/my/liked', query: { clientId: cid } });
          await call({ path: '/api/my/playlists', query: { clientId: cid } });
          for (const offset of [0, 50, 100]) await call({ path: '/api/my/playlist-tracks', query: { clientId: cid, id: 'PL00000000000000000001', offset: String(offset) } });
        } else {
          await call({ method: 'POST', path: '/api/my/save', body: { clientId: cid, uri: `spotify:track:L${String(Math.floor(rand() * 50)).padStart(15, '0')}` } });
        }
        nextAt[i] = now() + 60000 + Math.floor(rand() * 180000); // 1〜4分ごとに何かする
      }
      tick(1000);
    }
    // 30秒ごとの窓で数える
    let maxWindow = 0;
    let j = 0;
    for (let i = 0; i < calls.length; i++) {
      while (calls[i].at - calls[j].at >= 30000) j++;
      maxWindow = Math.max(maxWindow, i - j + 1);
    }
    const perMin = (calls.length / 40).toFixed(1);
    console.log(`    (参考) 40分で${calls.length}回(1分あたり${perMin}回)・30秒あたり最大${maxWindow}回・混雑で断ったのは${statuses.busy}回・リクエスト${adds}曲`);
    assert.ok(maxWindow <= 60, `30秒に${maxWindow}回もSpotifyを呼んだ`);
    assert.strictEqual(statuses.other, 0, '想定外のエラーがあった: ' + others.slice(0, 3).join(' | '));
    assert.strictEqual(r.pollErr, null, String(r.pollErr));
    // 断られても数秒待てば使える(画面は自動でやり直す)
    assert.ok(busyWaits.every((ms) => ms <= 30000), JSON.stringify(busyWaits.slice(0, 5)));
    // リクエストは順番に流れている(40分 ≒ 13曲)
    assert.ok(r.history.filter((h) => h.source === 'request').length >= 10, `流れたリクエストが少ない: ${r.history.length}`);
  });

  await test('パーティーの想定: 以前のやり方(3秒ごとの確認・検索の使い回しなし)より、Spotifyへのアクセスが大幅に少ない', async () => {
    // 誰も操作していない1時間(ホストの音楽だけ流れている)。以前は3秒ごとに確認していたので1時間で1200回
    const { r, calls, tick, now } = partyRoom();
    const end = now() + 3600 * 1000;
    let next = now();
    while (now() < end) {
      if (now() >= next) {
        await r.pollTick();
        next = now() + r.nextPollDelay(10000, false);
      }
      tick(500);
    }
    const n = spotifyCalls(calls, /GET \/me\/player$/);
    assert.ok(n <= 200, `見ている人がいないのに1時間で${n}回も確認した`);
  });

  console.log(failures === 0 ? '\nすべて成功' : `\n${failures}件失敗`);
  process.exit(failures === 0 ? 0 : 1);
})();
