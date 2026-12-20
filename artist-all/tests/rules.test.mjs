// rules.js の単体テスト。npm 不要: リポジトリ直下で
//   node --test artist-all/tests/
// を実行する。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan, detectLive, hasVersionWord, normalizeTitle, normalizeDate, albumRank,
} from '../js/rules.js';

const ME = 'artistMe';
const OTHER = 'artistOther';

// テスト用の作品
const ALBUM_1 = { id: 'alb1', name: 'First Album', albumType: 'album', albumGroup: 'album', releaseDate: '2021-03-01' };
const SINGLE_1 = { id: 'sgl1', name: 'Hit Single', albumType: 'single', albumGroup: 'single', releaseDate: '2020-10-01' };
const COMP_1 = { id: 'cmp1', name: 'Best Of', albumType: 'compilation', albumGroup: 'compilation', releaseDate: '2024-01-01' };
const OMNI = { id: 'omni', name: 'Various Hits', albumType: 'compilation', albumGroup: 'appears_on', releaseDate: '2019-01-01' };
const LIVE_ALBUM = { id: 'live1', name: 'Kroi Live at 日本武道館', albumType: 'album', albumGroup: 'album', releaseDate: '2023-05-01' };
const YEAR_ONLY = { id: 'yr', name: 'Old EP', albumType: 'single', albumGroup: 'single', releaseDate: '2019' };

let seq = 0;
function t(name, album, opt = {}) {
  seq++;
  const id = opt.id || `t${seq}`;
  return {
    key: `${album.id}:${opt.disc || 1}:${opt.no || seq}:${id}`,
    id,
    uri: `spotify:track:${id}`,
    name,
    durationMs: opt.dur ?? 200000,
    discNumber: opt.disc || 1,
    trackNumber: opt.no || seq,
    artistIds: opt.artists || [ME],
    artistNames: (opt.artists || [ME]).map((a) => a),
    isrc: opt.isrc === undefined ? `JPX${seq}` : opt.isrc,
    isPlayable: opt.playable,
    album,
  };
}

const names = (plan) => plan.finalGroups.map((g) => `${g.rep.name}@${g.rep.album.id}`);

test('ルール3: 対象アーティストを含まない曲(カバー・オムニバスの他人の曲)は除外', () => {
  const plan = buildPlan([
    t('Mine', OMNI, { isrc: 'A1' }),
    t('Someone Else', OMNI, { isrc: 'B1', artists: [OTHER] }),
    t('Feat', OMNI, { isrc: 'C1', artists: [OTHER, ME] }),
  ], ME);
  assert.deepEqual(names(plan).sort(), ['Feat@omni', 'Mine@omni']);
  assert.equal(plan.stats.otherArtistCount, 1);
});

test('ルール4: ライブ判定(曲名・アルバム名)と誤判定しない語', () => {
  assert.ok(detectLive({ name: 'Song (Live)', album: { name: 'X' } }));
  assert.ok(detectLive({ name: 'Song - Live at Zepp', album: { name: 'X' } }));
  assert.ok(detectLive({ name: 'Song', album: { name: 'Live from Tokyo' } }));
  assert.ok(detectLive({ name: 'Song', album: { name: 'ワンマンライブ 2023' } }));
  assert.ok(detectLive({ name: 'Song (ライヴ)', album: { name: 'X' } }));
  assert.ok(detectLive({ name: 'ＬＩＶＥ', album: { name: 'X' } }), '全角');
  assert.equal(detectLive({ name: 'Alive', album: { name: 'Deliver' } }), null);
  assert.equal(detectLive({ name: 'Olive', album: { name: 'Lively' } }), null);
  const hit = detectLive({ name: 'Song', album: { name: 'Kroi Live at 日本武道館' } });
  assert.deepEqual(hit, { where: 'アルバム名', matched: 'Live' });
});

test('ルール4: ライブは除外し一覧に出す。「含める」にすると残る', () => {
  const live = t('Song', LIVE_ALBUM, { isrc: 'L1' });
  const studio = t('Song', ALBUM_1, { isrc: 'S1' });
  let plan = buildPlan([live, studio], ME);
  assert.deepEqual(names(plan), ['Song@alb1']);
  assert.equal(plan.stats.liveExcluded, 1);
  assert.equal(plan.live[0].included, false);
  plan = buildPlan([live, studio], ME, { liveIncluded: new Set([live.key]) });
  assert.equal(plan.stats.liveExcluded, 0);
  assert.equal(plan.finalGroups.length, 2);
});

test('ルール5: 本人のリミックス・リマスター・別バージョンは別曲として残る', () => {
  const plan = buildPlan([
    t('Song', ALBUM_1, { isrc: 'O1' }),
    t('Song (Remix)', SINGLE_1, { isrc: 'R1', dur: 250000 }),
    t('Song - 2024 Remaster', COMP_1, { isrc: 'M1' }),
    t('Song (Acoustic Ver.)', SINGLE_1, { isrc: 'V1', dur: 201000 }),
  ], ME);
  assert.equal(plan.finalGroups.length, 4);
  assert.equal(plan.dupGroups.length, 0);
});

test('ルール6: 同じ ISRC は1曲に。アルバム > シングル > コンピの順で残す', () => {
  const plan = buildPlan([
    t('Hit', COMP_1, { isrc: 'jpx001 ' }), // 大文字小文字・空白の違いも同一扱い
    t('Hit', SINGLE_1, { isrc: 'JPX001' }),
    t('Hit', ALBUM_1, { isrc: 'JPX001' }),
  ], ME);
  assert.deepEqual(names(plan), ['Hit@alb1']);
  assert.equal(plan.stats.isrcMergedCount, 2);
});

test('ルール6: 参加作品(appears_on)は本人のコンピより優先度が低い', () => {
  assert.ok(albumRank(COMP_1) < albumRank(OMNI));
  const plan = buildPlan([
    t('X', OMNI, { isrc: 'Q1' }),
    t('X', COMP_1, { isrc: 'Q1' }),
  ], ME);
  assert.deepEqual(names(plan), ['X@cmp1']);
});

test('ルール6+9: 同じ録音で再生可能な盤があれば、優先順位が低くてもそちらを残す', () => {
  const plan = buildPlan([
    t('Y', ALBUM_1, { isrc: 'P1', playable: false }),
    t('Y', SINGLE_1, { isrc: 'P1', playable: true }),
  ], ME);
  assert.deepEqual(names(plan), ['Y@sgl1']);
  assert.equal(plan.stats.unplayableGroups, 0);
});

test('ルール7: ISRC の無い曲だけ曲名+長さ±2秒で統合', () => {
  const plan = buildPlan([
    t('Song A', ALBUM_1, { isrc: 'A1', dur: 200000 }),
    t('song  a', SINGLE_1, { isrc: null, dur: 201900 }), // 表記ゆれ+1.9秒 → 統合
    t('Song A', COMP_1, { isrc: null, dur: 202500 }),     // 2.5秒差 → 統合しない
  ], ME);
  assert.equal(plan.stats.nameMergedCount, 1);
  assert.equal(plan.finalGroups.length, 2);
  // 統合先グループは ISRC を保持している(既存プレイリスト照合用)
  const g = plan.finalGroups.find((x) => x.members.length === 2);
  assert.ok(g.isrcs.has('A1'));
});

test('ルール7: ISRC がある曲どうしは自動統合しない(→ルール8の候補)', () => {
  const plan = buildPlan([
    t('Twin', ALBUM_1, { isrc: 'T1', dur: 200000 }),
    t('Twin', SINGLE_1, { isrc: 'T2', dur: 200500 }),
  ], ME);
  assert.equal(plan.stats.nameMergedCount, 0);
  assert.equal(plan.finalGroups.length, 2);
  assert.equal(plan.dupGroups.length, 1);
});

test('ルール8: 重複候補はチェックを外したものだけ除外される', () => {
  const a = t('Twin', ALBUM_1, { isrc: 'T1', dur: 200000 });
  const b = t('Ｔｗｉｎ', SINGLE_1, { isrc: 'T2', dur: 201500 }); // 全角表記ゆれ
  const plan = buildPlan([a, b], ME, { dupExcluded: new Set([b.key]) });
  assert.equal(plan.dupGroups.length, 1);
  assert.deepEqual(names(plan), ['Twin@alb1']);
  assert.equal(plan.stats.dupExcludedCount, 1);
});

test('ルール8: remix / remaster / edit / inst / ver. を含むものは候補にしない', () => {
  for (const n of ['X (Remix)', 'X - Remastered', 'X (Radio Edit)', 'X (Inst.)', 'X Instrumental', 'X (Ver.2)', 'X Version', 'X (リミックス)', 'X (インスト)']) {
    assert.ok(hasVersionWord(n), n);
  }
  for (const n of ['X Edition', 'Instinct', 'Fever', 'Universe']) {
    assert.equal(hasVersionWord(n), false, n);
  }
  const plan = buildPlan([
    t('Y (Remix)', ALBUM_1, { isrc: 'R1', dur: 200000 }),
    t('Y (Remix)', SINGLE_1, { isrc: 'R2', dur: 200000 }),
  ], ME);
  assert.equal(plan.dupGroups.length, 0);
  assert.equal(plan.finalGroups.length, 2);
});

test('ルール8: 長さが2秒を超えて違えば候補にしない', () => {
  const plan = buildPlan([
    t('Z', ALBUM_1, { isrc: 'Z1', dur: 200000 }),
    t('Z', SINGLE_1, { isrc: 'Z2', dur: 203000 }),
  ], ME);
  assert.equal(plan.dupGroups.length, 0);
});

test('ルール9: 再生不可は除外して数える', () => {
  const plan = buildPlan([
    t('Gone', ALBUM_1, { isrc: 'G1', playable: false }),
    t('Here', ALBUM_1, { isrc: 'H1', playable: true }),
  ], ME);
  assert.deepEqual(names(plan), ['Here@alb1']);
  assert.equal(plan.stats.unplayableGroups, 1);
});

test('ルール10: リリース日の古い順 → ディスク番号 → トラック番号', () => {
  const plan = buildPlan([
    t('A-d2t1', ALBUM_1, { disc: 2, no: 1, isrc: 'o1' }),
    t('A-d1t2', ALBUM_1, { disc: 1, no: 2, isrc: 'o2' }),
    t('A-d1t1', ALBUM_1, { disc: 1, no: 1, isrc: 'o3' }),
    t('S-1', SINGLE_1, { no: 1, isrc: 'o4' }),
    t('Y-1', YEAR_ONLY, { no: 1, isrc: 'o5' }),
  ], ME);
  assert.deepEqual(plan.finalGroups.map((g) => g.rep.name), ['Y-1', 'S-1', 'A-d1t1', 'A-d1t2', 'A-d2t1']);
});

test('正規化: NFKC・記号・客演表記', () => {
  assert.equal(normalizeTitle('Ｆｉｒｅ　Ｂｒａｉｎ'), normalizeTitle('Fire Brain'));
  assert.equal(normalizeTitle('Song (feat. Someone)'), normalizeTitle('Song'));
  assert.notEqual(normalizeTitle('Song (Remix)'), normalizeTitle('Song'));
  assert.equal(normalizeTitle('夜〜明け'), normalizeTitle('夜～明け'));
  assert.equal(normalizeDate('2019'), '2019-00-00');
  assert.equal(normalizeDate('2019-05'), '2019-05-00');
});

// ---- 検証で見つかった不具合の回帰テスト ----

test('回帰: ルール7は統合を重ねても±2秒を超えない(全員との差で判定)', () => {
  const plan = buildPlan([
    t('Song', COMP_1, { isrc: 'C1', dur: 200000 }),
    t('Song', ALBUM_1, { isrc: null, dur: 201900 }),
    t('Song', SINGLE_1, { isrc: null, dur: 203800 }), // 200.0秒とは3.8秒差 → 別グループ
  ], ME);
  assert.equal(plan.finalGroups.length, 2);
  assert.equal(plan.stats.nameMergedCount, 1);
});

test('回帰: 外した重複候補は、代表が入れ替わっても復活しない', () => {
  const LIVE_TITLE = { id: 'lt', name: 'Songs to Live By', albumType: 'album', albumGroup: 'album', releaseDate: '2010-01-01' };
  const single = t('Song', SINGLE_1, { isrc: 'AAA', dur: 200000 });
  const comp = t('Song', COMP_1, { isrc: 'BBB', dur: 200500 });
  const liveAlbum = t('Song', LIVE_TITLE, { isrc: 'AAA', dur: 200000 });
  const excluded = new Set([single.key]); // シングル側のグループを外した
  let plan = buildPlan([single, comp, liveAlbum], ME, { dupExcluded: excluded });
  assert.equal(plan.finalGroups.length, 1);
  // ライブ判定を取り消す → AAA グループの代表がアルバム盤に替わる
  plan = buildPlan([single, comp, liveAlbum], ME, { dupExcluded: excluded, liveIncluded: new Set([liveAlbum.key]) });
  assert.equal(plan.finalGroups.length, 1, '外したグループは外れたまま');
  assert.equal(plan.stats.dupExcludedCount, 1);
});

test('回帰: 記号だけの曲名どうしは同名扱いしない', () => {
  assert.notEqual(normalizeTitle('!'), normalizeTitle('?'));
  const plan = buildPlan([
    t('!', ALBUM_1, { isrc: null, dur: 200000 }),
    t('?', ALBUM_1, { isrc: null, dur: 200500 }),
  ], ME);
  assert.equal(plan.finalGroups.length, 2);
});

test('回帰: 数字や _ が直後に続く LIVE、Ver2', () => {
  assert.ok(detectLive({ name: 'X', album: { name: 'TOUR LIVE2023' } }));
  assert.ok(detectLive({ name: 'X', album: { name: 'LIVE_2020' } }));
  assert.ok(hasVersionWord('Song Ver2'));
});

test('回帰: ルール8の候補グループは両端でも±2秒以内', () => {
  const plan = buildPlan([
    t('W', ALBUM_1, { isrc: 'W1', dur: 200000 }),
    t('W', SINGLE_1, { isrc: 'W2', dur: 201900 }),
    t('W', COMP_1, { isrc: 'W3', dur: 203800 }),
  ], ME);
  assert.ok(plan.dupGroups.every((c) => {
    const d = c.map((g) => g.rep.durationMs);
    return Math.max(...d) - Math.min(...d) <= 2000;
  }));
});
