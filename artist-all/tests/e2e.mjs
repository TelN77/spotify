// e2e.mjs — 画面操作の通しテスト(任意。Playwright が入っている環境用)
//
// Spotify の認証サーバーと Web API を、ブラウザの通信差し替え(page.route)で
// 模擬応答に置き換えて、ログイン → 検索 → 収集 → 新規作成 → 既存に追加 を通す。
// 実行: リポジトリ直下で
//   python3 -m http.server 8080 --bind 127.0.0.1 &
//   node artist-all/tests/e2e.mjs
// (アプリ本体の動作には Playwright も npm も不要。テストのためだけに使う)
// Playwright はグローバル導入のものを require で読む(ESM の import はグローバルを探さないため)
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import assert from 'node:assert/strict';

const APP = 'http://127.0.0.1:8080/artist-all/';
const ME = 'kroiArtistId00000000aa';
const OTHER = 'otherArtistId000000bb';

// ---------------- 模擬カタログ ----------------
let n = 0;
const albums = [];     // 作品一覧(album_group 付き)
const albumTracks = new Map(); // album.id → SimplifiedTrack[]
const trackFull = new Map();   // track.id → { isrc, playable, relinkTo }

function addAlbum(name, type, group, date, tracks) {
  const id = `alb${String(albums.length).padStart(3, '0')}`;
  albums.push({ id, name, album_type: type, album_group: group, release_date: date, release_date_precision: date.length === 4 ? 'year' : 'day', images: [], external_urls: { spotify: `https://open.spotify.com/album/${id}` }, artists: [{ id: ME, name: 'Kroi' }], total_tracks: tracks.length });
  albumTracks.set(id, tracks.map((t, i) => {
    const tid = t.id || `trk${String(++n).padStart(5, '0')}`;
    trackFull.set(tid, { isrc: t.isrc, playable: t.playable ?? true, relinkTo: t.relinkTo });
    return {
      id: tid, uri: `spotify:track:${tid}`, name: t.name, duration_ms: t.dur ?? 200000,
      disc_number: t.disc ?? 1, track_number: i + 1, is_local: false, is_playable: t.playable ?? true,
      artists: (t.artists || [ME]).map((a) => ({ id: a, name: a === ME ? 'Kroi' : 'Other' })),
      external_urls: { spotify: `https://open.spotify.com/track/${tid}` },
    };
  }));
  return id;
}

// シングル(後にアルバムにも入る曲)
addAlbum('Fire Brain', 'single', 'single', '2020-02-01', [{ name: 'Fire Brain', isrc: 'JPFB0001' }]);
addAlbum('Shift', 'single', 'single', '2020-06-01', [{ name: 'Shift', isrc: 'JPSH0001', dur: 200000 }]);
for (let i = 0; i < 8; i++) {
  addAlbum(`Single ${i}`, 'single', 'single', `2021-0${i + 1}-15`, [{ name: `Single Song ${i}`, isrc: `JPSS000${i}` }]);
}
// アルバム: シングル曲を ISRC 同一で収録 + Shift は別 ISRC・ほぼ同じ長さ(重複候補)
addAlbum('LENS', 'album', 'album', '2022-01-01', [
  { name: 'Fire Brain', isrc: 'JPFB0001' },
  { name: 'Shift', isrc: 'JPSH0002', dur: 201200 },
  { name: 'Shift (Remix)', isrc: 'JPSH0003', dur: 240000 },
  { name: 'Gone Song', isrc: 'JPGN0001', playable: false },
  { name: 'Relinked Song', isrc: 'JPRL0001', relinkTo: 'trkRELINKED' },
  ...Array.from({ length: 7 }, (_, i) => ({ name: `LENS Track ${i}`, isrc: `JPLE000${i}` })),
]);
// 55曲のアルバム(埋め込み tracks は50件まで → tracks.next を辿る必要がある)
addAlbum('Big Album', 'album', 'album', '2023-01-01',
  Array.from({ length: 55 }, (_, i) => ({ name: `Big ${i}`, isrc: `JPBG${String(i).padStart(4, '0')}`, disc: i < 30 ? 1 : 2 })));
// もう1枚(合計100曲を超えるように)
addAlbum('Third', 'album', 'album', '2024-01-01',
  Array.from({ length: 40 }, (_, i) => ({ name: `Third ${i}`, isrc: `JPTH${String(i).padStart(4, '0')}` })));
// ライブ盤
addAlbum('Kroi Live at 日本武道館', 'album', 'album', '2024-06-01', [
  { name: 'Fire Brain', isrc: 'JPFBLIVE' }, { name: 'Shift', isrc: 'JPSHLIVE' },
]);
// 曲名にだけ Live が付く曲(誤判定救済のテスト用: "Live Forever" はスタジオ曲)
addAlbum('Live Forever', 'single', 'single', '2024-08-01', [{ name: 'Live Forever', isrc: 'JPLF0001' }]);
// 本人のベスト盤: ISRC 同一 + ISRC なしで名前・長さが同じ曲
addAlbum('Best', 'compilation', 'compilation', '2025-01-01', [
  { name: 'Fire Brain', isrc: 'JPFB0001' },
  { name: 'ｂｉｇ　0', isrc: null, dur: 201000 }, // ISRC なし・全角表記ゆれ → Big 0 に統合
]);
// 参加作品: Kroi 曲1つ + 他人の曲 + 他人による Kroi 曲のカバー
addAlbum('Various Artists 2022', 'compilation', 'appears_on', '2022-05-01', [
  { name: 'Fire Brain', isrc: 'JPFB0001' },
  { name: 'Other Song', isrc: 'USOT0001', artists: [OTHER] },
  { name: 'Fire Brain (Cover)', isrc: 'USCV0001', artists: [OTHER] },
  { name: 'Collab', isrc: 'USCL0001', artists: [OTHER, ME] },
]);
for (let i = 0; i < 9; i++) {
  addAlbum(`Omnibus ${i}`, 'compilation', 'appears_on', `2023-0${i + 1}-10`, [{ name: `Someone ${i}`, isrc: `USSO000${i}`, artists: [OTHER] }]);
}
// 再リンク先トラック
trackFull.set('trkRELINKED', { isrc: 'JPRL0001', playable: true });

// ---------------- 模擬 API ----------------
const calls = [];
const playlistAdds = [];
let createdPlaylist = null;
const existingPlaylist = { id: 'plExisting', name: 'Kroi まとめ', owner: { id: 'me_user' }, items: { total: 2 }, external_urls: { spotify: 'https://open.spotify.com/playlist/plExisting' } };
let first429Done = false;

function simplifiedAlbum(a) { return { ...a }; }

function handleApi(url, method, body) {
  const u = new URL(url);
  const p = u.pathname.replace('/v1', '');
  const q = u.searchParams;
  calls.push(`${method} ${p}?${q}`);
  const page = (items, limit, offset, base) => {
    const next = offset + limit < items.length ? `${base}${base.includes('?') ? '&' : '?'}offset=${offset + limit}&limit=${limit}` : null;
    return { href: url, items: items.slice(offset, offset + limit), limit, offset, total: items.length, next, previous: null };
  };

  if (p === '/me') return { id: 'me_user', display_name: 'テストユーザー' };
  if (p === '/search') {
    assert.ok(Number(q.get('limit')) <= 10, 'search limit <= 10');
    return { artists: { items: [
      { id: ME, name: 'Kroi', images: [], external_urls: { spotify: `https://open.spotify.com/artist/${ME}` } },
      { id: OTHER, name: 'Kroi (Tribute)', images: [], external_urls: { spotify: '#' } },
    ] } };
  }
  const mArtAlb = p.match(/^\/artists\/([^/]+)\/albums$/);
  if (mArtAlb) {
    const limit = Number(q.get('limit') || 5);
    assert.ok(limit <= 10, 'artist albums limit <= 10');
    const offset = Number(q.get('offset') || 0);
    if (offset === 10 && !first429Done) { first429Done = true; return { __status: 429, __retryAfter: '1', error: { status: 429, message: 'Too many requests' } }; }
    const groups = (q.get('include_groups') || '').split(',');
    const list = albums.filter((a) => groups.includes(a.album_group));
    const base = `https://api.spotify.com/v1/artists/${mArtAlb[1]}/albums?include_groups=${q.get('include_groups')}${q.get('market') ? '&market=' + q.get('market') : ''}`;
    return page(list.map(simplifiedAlbum), limit, offset, base);
  }
  if (p === '/albums') {
    const ids = q.get('ids').split(',');
    assert.ok(ids.length <= 20, 'albums ids <= 20');
    return { albums: ids.map((id) => {
      const a = albums.find((x) => x.id === id);
      const { album_group, ...rest } = a; // GET /albums は album_group を返さない
      const tr = albumTracks.get(id);
      return { ...rest, tracks: page(tr, 50, 0, `https://api.spotify.com/v1/albums/${id}/tracks`) };
    }) };
  }
  const mAlbTr = p.match(/^\/albums\/([^/]+)\/tracks$/);
  if (mAlbTr) {
    const limit = Number(q.get('limit') || 20);
    return page(albumTracks.get(mAlbTr[1]), limit, Number(q.get('offset') || 0), `https://api.spotify.com/v1/albums/${mAlbTr[1]}/tracks`);
  }
  if (p === '/tracks') {
    const ids = q.get('ids').split(',');
    assert.ok(ids.length <= 50, 'tracks ids <= 50');
    return { tracks: ids.map((id) => {
      const f = trackFull.get(id);
      if (!f) return null;
      const outId = f.relinkTo || id; // 再リンク: 返る ID が変わる
      const simple = [...albumTracks.values()].flat().find((t) => t.id === id);
      return { ...simple, id: outId, uri: `spotify:track:${outId}`, external_ids: f.isrc ? { isrc: f.isrc } : {}, is_playable: f.playable, type: 'track' };
    }) };
  }
  if (p === '/me/playlists' && method === 'POST') {
    assert.equal(body.public, false, 'public:false を明示');
    createdPlaylist = { id: 'plNew', name: body.name, external_urls: { spotify: 'https://open.spotify.com/playlist/plNew' } };
    return { __status: 201, ...createdPlaylist };
  }
  if (p === '/me/playlists') return page([existingPlaylist, { id: 'plOthers', name: '他人の', owner: { id: 'someone' } }], 50, 0, 'x');
  const mItems = p.match(/^\/playlists\/([^/]+)\/items$/);
  if (mItems && method === 'POST') {
    assert.ok(body.uris.length <= 100, 'items <= 100');
    playlistAdds.push({ id: mItems[1], uris: body.uris });
    return { __status: 201, snapshot_id: 'x' };
  }
  if (mItems) {
    // 既存プレイリスト: Fire Brain(シングル盤 URI)と、ISRC だけ一致する別 URI の Big 0
    const fb = albumTracks.get('alb000')[0];
    return page([
      { item: { type: 'track', uri: fb.uri, external_ids: { isrc: 'JPFB0001' } }, is_local: false },
      { item: { type: 'track', uri: 'spotify:track:someOtherCopy', external_ids: { isrc: 'JPBG0000' } }, is_local: false },
      { item: null, is_local: false },
    ], 100, 0, 'x');
  }
  return { __status: 404, error: { status: 404, message: `mock: unknown ${p}` } };
}

// ---------------- テスト本体 ----------------
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1 }); // Galaxy S24 相当の CSS 幅
const consoleErrors = [];
page.on('pageerror', (e) => consoleErrors.push(String(e)));
page.on('dialog', (d) => d.accept());

await page.route('https://accounts.spotify.com/**', async (route) => {
  const req = route.request();
  const u = new URL(req.url());
  if (u.pathname === '/authorize') {
    assert.equal(u.searchParams.get('redirect_uri'), APP);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(u.searchParams.get('scope'), 'playlist-modify-private playlist-read-private playlist-modify-public');
    const back = `${APP}?code=CODE123&state=${u.searchParams.get('state')}`;
    return route.fulfill({ status: 302, headers: { location: back } });
  }
  if (u.pathname === '/api/token') {
    const form = new URLSearchParams(req.postData());
    if (form.get('grant_type') === 'authorization_code') {
      assert.ok(form.get('code_verifier'));
      return route.fulfill({ json: { access_token: 'AT1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'RT1' } });
    }
    return route.fulfill({ json: { access_token: 'AT2', token_type: 'Bearer', expires_in: 3600, refresh_token: 'RT2' } });
  }
  return route.abort();
});

await page.route('https://api.spotify.com/**', async (route) => {
  const req = route.request();
  let body;
  try { body = req.postDataJSON(); } catch { body = undefined; }
  let res;
  try { res = handleApi(req.url(), req.method(), body); } catch (e) {
    console.error('MOCK ASSERTION', e.message);
    return route.fulfill({ status: 500, json: { error: { status: 500, message: e.message } } });
  }
  const { __status = 200, __retryAfter, ...json } = res;
  return route.fulfill({ status: __status, json, headers: __retryAfter ? { 'Retry-After': __retryAfter } : {} });
});

await page.goto(APP);
// 初期設定
await page.fill('#input-client-id', '0123456789abcdef0123456789abcdef');
await page.click('#form-client-id button');
await page.click('#btn-login');
await page.waitForSelector('#screen-app:not(.hidden)');
assert.equal(await page.textContent('#user-name'), 'テストユーザー');
assert.equal(new URL(page.url()).search, '', 'code が URL から消えている');

// 検索 → 作品プレビュー → 決定
await page.fill('#input-artist', 'Kroi');
await page.click('#form-search button');
await page.waitForSelector('.candidate');
assert.equal(await page.locator('.candidate').count(), 2);
await page.locator('.candidate').first().getByText('作品を見る').click();
await page.waitForSelector('.preview:not(.hidden) li');
await page.locator('.candidate').first().getByText('この人に決定').click();

// 収集
await page.click('#btn-collect');
await page.waitForSelector('#step-review:not(.hidden)', { timeout: 30000 });
if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/review.png`, fullPage: true });

const summary = Object.fromEntries(await page.$$eval('#summary dt', (dts) => dts.map((dt) => [dt.textContent, dt.nextElementSibling.textContent])));
console.log('まとめ:', summary);

// 期待値:
//   本人曲 = 単曲10(Fire Brain, Shift, Single×8) + LENS 12 + Big 55 + Third 40 + Live 2 + Live Forever 1 + Best 2 + VA(Fire Brain, Collab) 2 = 124
//   ISRC 統合: Fire Brain が4盤(single, LENS, Best, VA) → 3減
//   名前統合: ｂｉｇ　0 → 1
//   ライブ除外: 武道館2 + Live Forever 1 = 3
//   再生不可: Gone Song 1
//   最終 = 124 - 3 - 3 - 1 - 1 = 116
assert.equal(summary['うち本人が参加している曲'], '124');
assert.equal(summary['ISRC で統合した数'], '3');
assert.equal(summary['曲名＋長さで統合した数(ISRC なし)'], '1');
assert.equal(summary['ライブとして除外'], '3');
assert.equal(summary['再生不可で除外'], '1');
assert.equal(summary['プレイリストに入れる曲数'], '116');
assert.equal(await page.textContent('#dup-count'), '1 組', 'Shift のシングルとアルバムが重複候補');

// 並び順: 先頭は 2020-02-01 の Fire Brain は LENS(アルバム)版が代表になるので LENS の日付で並ぶ
const finalNames = await page.$$eval('#final-list li .track-title', (els) => els.map((e) => e.textContent));
assert.equal(finalNames[0], 'Shift', '2020-06-01 のシングル Shift が最古(Fire Brain はアルバム版が代表)');
assert.ok(finalNames.includes('Collab / Other'));
assert.ok(!finalNames.some((x) => x.startsWith('Fire Brain (Cover)')), '他人のカバーは入らない');

// 重複候補: シングル版 Shift のチェックを外す → 115
await page.locator('#dup-list .check-row').first().locator('input').uncheck();
assert.equal(await page.locator('#summary dd.total').textContent(), '115');
// ライブ誤判定の救済: Live Forever を含める → 116
await page.click('#live-section summary');
await page.locator('#live-list li', { hasText: 'Live Forever' }).locator('input').check();
assert.equal(await page.locator('#summary dd.total').textContent(), '116');

// 新規作成
const defaultName = await page.inputValue('#input-playlist-name');
assert.match(defaultName, /^Kroi 全曲（\d{4}-\d{2}-\d{2}）$/);
await page.click('#btn-run');
await page.waitForSelector('#run-result:not(.hidden)');
console.log('新規作成の結果:', await page.textContent('#run-result'));
assert.equal(createdPlaylist.name, defaultName);
const newAdds = playlistAdds.filter((a) => a.id === 'plNew');
assert.deepEqual(newAdds.map((a) => a.uris.length), [100, 16], '100件ずつ分割');
const allNew = newAdds.flatMap((a) => a.uris);
assert.ok(allNew.includes('spotify:track:trkRELINKED'), '再リンク後の URI を使う');
assert.equal(new Set(allNew).size, allNew.length, '重複なし');

// 既存に追加: Fire Brain(URI一致)と Big 0(ISRC一致)はスキップ → 114
await page.check('input[name="mode"][value="existing"]');
await page.waitForSelector('#select-playlist option[value="plExisting"]', { state: 'attached' });
assert.equal(await page.locator('#select-playlist option').count(), 1, '他人のプレイリストは出さない');
await page.click('#btn-run');
await page.waitForFunction(() => document.querySelector('#run-result').textContent.includes('Kroi まとめ'));
console.log('追加モードの結果:', await page.textContent('#run-result'));
const exAdds = playlistAdds.filter((a) => a.id === 'plExisting').flatMap((a) => a.uris);
assert.equal(exAdds.length, 114);

// 429(reason なし)で Retry-After に従って再試行したこと
assert.ok(first429Done);
assert.equal(calls.filter((c) => c.includes('/albums?') && c.includes('offset=10')).length, 2, '429 後に同じページを再取得');
// market=from_token が付いていること
assert.ok(calls.some((c) => c.startsWith('GET /tracks?') && c.includes('market=from_token')));

// ログアウトでトークンが消える
await page.click('#btn-logout');
const tokens = await page.evaluate(() => [localStorage.getItem('aa_access_token'), localStorage.getItem('aa_refresh_token'), localStorage.getItem('aa_client_id')]);
assert.deepEqual(tokens, [null, null, '0123456789abcdef0123456789abcdef']);

assert.deepEqual(consoleErrors, []);
console.log('E2E: すべて成功');
await browser.close();
