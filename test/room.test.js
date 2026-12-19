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

  console.log(failures === 0 ? '\nすべて成功' : `\n${failures}件失敗`);
  process.exit(failures === 0 ? 0 : 1);
})();
