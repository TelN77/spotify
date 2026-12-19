'use strict';

/**
 * プレイリスト応答のパース処理のテスト。
 * Spotifyの仕様変更で応答の形が変わっても曲を取り出せることを確認する。
 *
 *   node test/parse.test.js
 */

const assert = require('assert');
const { extractTracks, extractPlaylistEntries, sameUri, playlistTrackCount, parsePlaylistId, nextPlaylistOffset } = require('../core/room.js');

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log('  ✅ ' + name);
  } catch (e) {
    failures++;
    console.log('  ❌ ' + name + '\n     ' + (e.message || e));
  }
}

const track = (id, name) => ({
  uri: 'spotify:track:' + id,
  id,
  name,
  duration_ms: 200000,
  artists: [{ name: 'Artist ' + id }],
  album: { images: [{ url: 'big' }, { url: 'small' }] },
});

console.log('プレイリスト応答のパース');

test('従来の形式 items[].track', () => {
  const page = { items: [{ track: track('a', 'A') }, { track: track('b', 'B') }], next: null };
  const out = extractTracks(page);
  assert.deepStrictEqual(out.map((t) => t.name), ['A', 'B']);
  assert.strictEqual(out[0].artists, 'Artist a');
  assert.strictEqual(out[0].image, 'small');
  assert.strictEqual(out[0].durationMs, 200000);
});

test('新形式 items[] にトラックが直接入る', () => {
  const page = { items: [track('a', 'A'), track('b', 'B')], next: null };
  assert.deepStrictEqual(extractTracks(page).map((t) => t.name), ['A', 'B']);
});

test('キー名が data / item など別名でも拾える', () => {
  const page = { data: { entries: [{ item: track('a', 'A') }] } };
  assert.deepStrictEqual(extractTracks(page).map((t) => t.name), ['A']);
});

test('プレイリスト本体に曲が入っている形でも拾える', () => {
  const page = { name: 'PL', tracks: { items: [{ track: track('a', 'A') }] } };
  assert.deepStrictEqual(extractTracks(page).map((t) => t.name), ['A']);
});

test('トラック以外(アルバム・アーティスト・エピソード)は拾わない', () => {
  const page = {
    items: [
      { uri: 'spotify:album:x', name: 'Album' },
      { uri: 'spotify:episode:y', name: 'Episode' },
      { track: track('a', 'A') },
    ],
  };
  assert.deepStrictEqual(extractTracks(page).map((t) => t.name), ['A']);
});

test('linked_from の入れ子で同じ曲を二重に数えない', () => {
  const t = track('a', 'A');
  t.linked_from = { uri: 'spotify:track:old', id: 'old' };
  assert.deepStrictEqual(extractTracks({ items: [{ track: t }] }).map((x) => x.name), ['A']);
});

test('空の応答でも落ちない', () => {
  assert.deepStrictEqual(extractTracks({ items: [] }), []);
  assert.deepStrictEqual(extractTracks(null), []);
  assert.deepStrictEqual(extractTracks({}), []);
});

console.log('プレイリストの曲数');

test('tracks.total があればそれを使う', () => {
  assert.strictEqual(playlistTrackCount({ tracks: { total: 42 } }), 42);
});

test('別名フィールドにも対応する', () => {
  assert.strictEqual(playlistTrackCount({ track_count: 7 }), 7);
  assert.strictEqual(playlistTrackCount({ total_tracks: 9 }), 9);
});

test('曲数が分からない場合は null(UIで「0曲」と誤表示しない)', () => {
  assert.strictEqual(playlistTrackCount({ name: 'PL' }), null);
  assert.strictEqual(playlistTrackCount({ tracks: {} }), null);
});

console.log('ローカルファイルの曲');

// 本物のSpotifyが返すローカルファイルの形(id が無く、uri が spotify:local:...)
const localTrack = (n) => ({
  uri: `spotify:local:My+Band:My+Album:${n}:213`,
  id: null,
  is_local: true,
  name: n,
  duration_ms: 213000,
  artists: [{ name: 'My Band' }],
  album: { name: 'My Album', images: [] },
});
const spotifyTrack = (n) => ({ uri: 'spotify:track:' + n, id: n, name: n, artists: [], album: { images: [] } });

test('検索・お気に入り用の取り出しでは、ローカルファイルは含めない', () => {
  assert.deepStrictEqual(extractTracks({ items: [{ track: spotifyTrack('A') }, { track: localTrack('L') }] }).map((t) => t.name), ['A']);
});

test('プレイリストの曲としては、ローカルファイルも位置付きで取り出す', () => {
  const page = {
    offset: 100,
    items: [{ item: spotifyTrack('A') }, { item: localTrack('L') }, { item: null }, { item: localTrack('M') }],
  };
  const out = extractPlaylistEntries(page, 100, 'PLID');
  assert.deepStrictEqual(out.map((t) => t.name), ['A', 'L', 'M']);
  assert.strictEqual(out[0].local, undefined);
  assert.deepStrictEqual(
    out.filter((t) => t.local).map((t) => [t.pos, t.contextUri, t.trackId]),
    [[101, 'spotify:playlist:PLID', null], [103, 'spotify:playlist:PLID', null]],
    '削除済みの曲(null)があっても位置がずれてはいけない'
  );
});

test('ローカルファイルのURIは、空白の表記揺れ(+ と %20)を同じ曲とみなす', () => {
  assert.ok(sameUri('spotify:local:My+Band:Album:Song:200', 'spotify:local:My%20Band:Album:Song:200'));
  assert.ok(!sameUri('spotify:local:A:B:C:1', 'spotify:local:A:B:D:1'));
  assert.ok(!sameUri('spotify:track:X', 'spotify:track:Y'));
});

console.log('プレイリストIDの解釈');

test('URL・クエリ付きURL・URI・生IDのいずれも解釈できる', () => {
  const id = '3NtsRHB7JsxCpbukerFS1I';
  assert.strictEqual(parsePlaylistId(`https://open.spotify.com/playlist/${id}?si=abc`), id);
  assert.strictEqual(parsePlaylistId(`spotify:playlist:${id}`), id);
  assert.strictEqual(parsePlaylistId(id), id);
  assert.strictEqual(parsePlaylistId(''), null);
});

test('長いプレイリスト: 「次のページ」の印がどこにあっても続きを読む', () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ track: track('T' + i, 'S' + i) }));
  // いつもの形(印が一番外)
  assert.strictEqual(nextPlaylistOffset({ items, next: 'https://x', offset: 0, total: 120 }, 0), 50);
  // 曲の並びが入れ子(印も入れ子の中) … 以前はここで続きが無いと判断して途中で切れていた
  assert.strictEqual(nextPlaylistOffset({ items: { items, next: 'https://x', offset: 50, total: 120 } }, 50), 100);
  // 印が無くても、全体の件数より手前なら続きがある
  assert.strictEqual(nextPlaylistOffset({ items, offset: 0, total: 120 }, 0), 50);
  // 最後のページ
  assert.strictEqual(nextPlaylistOffset({ items: items.slice(0, 20), next: null, offset: 100, total: 120 }, 100), null);
  // 1ページが50曲より少なく返ってきても(上限の引き下げ)、実際の件数で進める
  assert.strictEqual(nextPlaylistOffset({ items: items.slice(0, 10), next: 'https://x', offset: 0, total: 120 }, 0), 10);
  // プレイリスト本体の形(曲は tracks の中)
  assert.strictEqual(nextPlaylistOffset({ name: 'PL', tracks: { items, next: 'https://x', offset: 0, total: 300 } }, 0), 50);
  assert.strictEqual(nextPlaylistOffset({ items: [], next: 'https://x' }, 0), null, '空のページで止まらないと無限に読み続ける');
});

console.log(failures === 0 ? '\nすべて成功' : `\n${failures}件失敗`);
process.exit(failures === 0 ? 0 : 1);
